import { chatAttachmentTool } from './chat-attachment-tool.js';
import { searchChatAttachmentTool } from './search-chat-attachment-tool.js';
import {
  ATTACHMENT_WRITE_REFUSAL,
  filterAttachmentGrepOutput,
  isAttachmentStorageFile,
  isAttachmentVirtualPath,
  physicalStateRefusal,
  physicalStateRefusalForReader,
  readBoundedAttachmentLines,
  resolveAttachmentVirtualPath,
  splitVirtualGlob,
  type AttachmentPathResult
} from '../workspace/attachment-path.js';
import { createSandboxFromEnv, withAttachmentIsolation, type SandboxExecResult } from '../sandbox/os-sandbox.js';
import { createRoomRouteTool } from '../rooms/route-tool.js';
import { createHistoryTools } from './history-tools.js';
import type { HistoryStore } from '../session/history-retrieval.js';
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import {
  persistCloudFolderAfterWrite,
  primaryWorkspacePath,
  resolveWorkspacePath,
  sandboxWorkspaceRoots
} from '../workspace/index.js';
import { resolvePermissionMode } from '../approval/permission-mode.js';
import { commandHardlineSandboxResult, commandHardlineToolResult } from '../sandbox/command-hardline.js';
import type { SkillManifest } from '../skills/skill-manifest.js';
import { manifestsForSession, noteActiveSkillManifest } from '../skills/skill-manifest-gate.js';
import { noteLoadedSkill } from '../skills/mandatory-skill-gate.js';
import { evaluateDefaultDenyPolicy, untrustedCorpusFromMessages } from '../safety/default-deny-policy.js';
import { sanitizeSpawnEnv } from '../sandbox/env-sanitizer.js';
import { buildRedactionEnv, redactToolContent } from '../sandbox/result-redaction.js';
import { createAgentSandboxFromEnv } from '../sandbox/create-agent-sandbox.js';
import type { AgentSandbox, AgentSandboxExecRequest } from '../sandbox/agent-sandbox-types.js';
import {
  DIRECT_ISOLATION_REFUSAL,
  decideShellIsolation,
  formatOsSandboxNote,
  isolationInputSchema,
  shellIsolationAvailability,
  type OsSandboxReason
} from '../sandbox/model-isolation.js';
import { createExternalAiTools } from './external-ai-tools.js';
import { shellArgsNeedApproval } from '../sandbox/bash-command-policy.js';
import { createRegisteredMachineTools, executeOnRegisteredMachine } from '../registered-machines/tools.js';
import { createAgentInboxTools } from '../agent-inbox/tools.js';
import { globWorkspaceFiles } from './glob-files.js';
import { isVaultMetadataDirName } from './markdown-vault-noise.js';
import { SENSITIVE_READ_REFUSAL, sensitiveReadRefusal } from '../workspace/sensitive-read.js';
import {
  OTHER_BOT_FILE_REFUSAL,
  SIBLING_FILE_REFUSAL,
  decideForkSiblingFileRead,
  filterGrepContent,
  type ForkSiblingFileFacts
} from '../bots/fork-sibling-isolation.js';
import { runWorkspaceGrep } from './grep-workspace.js';
import { readFileLineRange, shouldStreamReadFile } from './read-file-range.js';
import { lspSendRequest, parseLspConfigFromEnv } from './lsp-client.js';
import { fetchUrlText, webFetchAllowsPrivate, webSearchFromEnv } from './web-fetch.js';
import { fenceExternalContent, fenceShellOutput } from '../safety/external-content.js';
import { resolveProxyFakeIpMode, resolveWebSearchTemplate, WEB_SEARCH_NOT_CONFIGURED, type WebSettingsReadStore } from './web-settings.js';
import {
  HARNESS_ARTIFACT_DIR,
  HARNESS_ARTIFACT_FILES,
  type AgentSpec,
  type BackgroundJobRecord,
  type HarnessWriteSpecKind,
  type MailRecord,
  type RunContext,
  type SessionMessage,
  type TaskRecord,
  type TodoItem,
  type ToolContract,
  type ToolExecutionResult
} from '../types.js';
import { retrieveStoredToolResult, resolveToolResultLookup } from '../session/tool-result-retrieve.js';
import { createArtifactTools } from './artifact-tools.js';
import { createCompactContextTool } from './compact-context-tool.js';
import type { BotMemoryLookup } from '../memory/bot-memory-scope.js';
import { createMemoryTools, type ExtendedMemoryToolServices } from './memory-tools.js';
import { createPlanTools } from './plan-tools.js';
import { createInteractionTools } from './interaction-tools.js';
import { getBoundUserVault } from '../secrets/user-vault.js';
import { SECURE_FORM_META } from '../secrets/secure-form.js';
import { createSecureFormTool, secureFormPortFor } from './secure-form-tools.js';
import {
  A2UI_PROTOCOL_VERSION,
  AGENT_NATIVE_CATALOG_ID,
  BASIC_CATALOG_ID,
  surfaceIdOf,
  validateA2uiStream,
  type A2uiMessage
} from '../a2ui/index.js';

export interface RuntimeToolServices {
  chatAttachmentStore?: import('../storage.js').SqliteStateStore;
  currentUserText?(sessionId: string): Promise<string>;
  loadSkill: (
    name: string,
    sessionId: string
  ) => Promise<{ content?: string; error?: string; manifest?: SkillManifest; skillId?: string; requiredSkills?: string[] }>;
  searchSkills: (
    query: string,
    sessionId: string,
    limit?: number
  ) => Promise<{ content: string }>;
  updateTodo: (sessionId: string, items: TodoItem[]) => Promise<TodoItem[]>;
  createTask: (input: {
    title: string;
    description?: string;
    blockedBy?: string[];
    ownerAgentId?: string;
    sessionId?: string;
    parentTaskId?: string;
    metadata?: Record<string, unknown>;
  }) => Promise<TaskRecord>;
  getTask: (taskId: string) => Promise<TaskRecord | undefined>;
  listTasks: () => Promise<TaskRecord[]>;
  updateTask: (
    taskId: string,
    patch: Partial<Pick<TaskRecord, 'status' | 'ownerAgentId' | 'blockedBy' | 'workspaceId' | 'metadata'>>
  ) => Promise<TaskRecord>;
  harnessWriteSpec: (
    context: RunContext,
    input: { kind: HarnessWriteSpecKind; content: string }
  ) => Promise<string>;
  spawnSubagent: (
    context: RunContext,
    prompt: string,
    role?: string,
    opts?: {
      allowedTools?: string[];
      model?: string;
      minConfidence?: number;
      summaryMaxChars?: number;
      signal?: AbortSignal;
      scratchKeyFilter?: (key: string) => boolean;
    }
  ) => Promise<string>;
  /** Structured form; `ok: false` when the child is parked on approval or failed. */
  spawnSubagentOutcome?: (
    context: RunContext,
    prompt: string,
    role?: string,
    opts?: {
      allowedTools?: string[];
      model?: string;
      minConfidence?: number;
      summaryMaxChars?: number;
      signal?: AbortSignal;
      scratchKeyFilter?: (key: string) => boolean;
    }
  ) => Promise<{ ok: boolean; content: string }>;
  spawnTeammate: (context: RunContext, input: { name: string; role: string; prompt: string }) => Promise<string>;
  spawnTeammateOutcome?: (
    context: RunContext,
    input: { name: string; role: string; prompt: string }
  ) => Promise<{ ok: boolean; content: string }>;
  listAgents: () => Promise<AgentSpec[]>;
  sendMail: (
    context: RunContext,
    input: { toAgentId: string; content: string; type?: string; correlationId?: string }
  ) => Promise<MailRecord>;
  readInbox: (agentId: string) => Promise<MailRecord[]>;
  startBackgroundJob: (
    sessionId: string,
    command: string,
    options?: { isolation?: unknown }
  ) => Promise<BackgroundJobRecord>;
  /** True only when a person has approved this exact direct-isolation call. Missing hook fails closed. */
  directIsolationApproved?: (sessionId: string, toolName: string, args: Record<string, unknown>) => boolean;
  getBackgroundJob: (jobId: string) => Promise<BackgroundJobRecord | undefined>;
  listBackgroundJobs: (sessionId?: string) => Promise<BackgroundJobRecord[]>;
  listWorkspaces: () => Promise<Array<{ id: string; taskId: string; name: string; rootPath: string; mode: string }>>;
  upsertSessionMemory: (
    sessionId: string,
    scope: 'scratch' | 'long',
    key: string,
    value: string,
    metadata?: Record<string, unknown>
  ) => Promise<void>;
  listSessionMemory: (sessionId: string, scope?: 'scratch' | 'long') => Promise<unknown[]>;
  deleteSessionMemory: (sessionId: string, scope: 'scratch' | 'long', key: string) => Promise<boolean>;
  upsertAgentMemory?: (input: {
    scope: import('../memory/types.js').MemoryScope;
    namespace: string;
    key: string;
    value: string;
    sessionId?: string;
    userId?: string;
    tenantId?: string;
    agentId?: string;
  }) => Promise<void>;
  listAgentMemory?: (input: {
    scope: import('../memory/types.js').MemoryScope;
    sessionId?: string;
    userId?: string;
    tenantId?: string;
    tenantOrGlobal?: boolean;
    agentId?: string;
    agentUnscoped?: boolean;
    query?: string;
    limit?: number;
  }) => Promise<unknown[]>;
  prefetchAgentMemory?: (input: {
    sessionId: string;
    userId?: string;
    tenantId?: string;
    query?: string;
    limit?: number;
    agentId?: string;
  }) => Promise<unknown[]>;
  getAgentMemoryById?: (id: string) => Promise<import('../memory/types.js').AgentMemory | null>;
  botLookup?: BotMemoryLookup;
  visionAnalyze: (input: {
    sessionId: string;
    assetIds: string[];
    prompt: string;
    signal?: AbortSignal;
  }) => Promise<string>;
  historyStore?: HistoryStore;
  /** Current-session transcript only. Used by retrieve_tool_result. */
  listSessionMessages?: (sessionId: string) => SessionMessage[];
  compactContext?: (context: RunContext, opts?: { force?: boolean }) => Promise<string>;
  /** Lab KV for web_search URL; env is CI fallback. */
  webSearchSettingsStore?: WebSettingsReadStore;
  /** Personal registered machines (≠ Factory SSH). When set, bash/read_file honor machineId. */
  registeredMachines?: import('../registered-machines/port.js').RegisteredMachinePort;
  /** Store needed to resolve principal for machineId-gated bash/read_file. */
  stateStore?: import('../storage.js').SqliteStateStore;
  /** Agent native email inbox (product-domain). When set, list_email_inboxes/claim_email_inbox/search_email_threads/read_email_thread are available. */
  agentInbox?: import('../agent-inbox/port.js').AgentInboxPort;
  /** Sibling-file facts for a sub-task read. Missing hook keeps the previous read behavior. */
  forkSiblingFileFacts?: (context: RunContext) => ForkSiblingFileFacts;
  /** Record a file this sub-task just created so siblings cannot read it. */
  noteForkSiblingWrite?: (context: RunContext, absolutePath: string) => void;
}

// Lazy singleton — native | remote_vm | microservice via RAW_AGENT_AGENT_SANDBOX_KIND
let _agentSandbox: AgentSandbox | undefined;
function getAgentSandbox(): AgentSandbox {
  if (!_agentSandbox) _agentSandbox = createAgentSandboxFromEnv();
  return _agentSandbox;
}

let nativeShellSandbox: ReturnType<typeof createSandboxFromEnv> | undefined;

function executeSandboxWithTimeout(request: AgentSandboxExecRequest): Promise<Omit<SandboxExecResult, 'tier'>> {
  const sandbox = getAgentSandbox();
  if (sandbox.kind !== 'native') return sandbox.execute(request);

  // Read the native result directly because the generic adapter drops the timeout flag.
  const denied = commandHardlineSandboxResult(request.command, 'native');
  if (denied) return Promise.resolve(denied);
  nativeShellSandbox ??= createSandboxFromEnv();
  return nativeShellSandbox.execute(request.command, request.cwd, {
    workspace: request.workspace,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
    allowNetwork: request.allowNetwork,
    sessionId: request.sessionId,
    mode: request.isolation,
    strict: request.isolation !== undefined
  });
}

/** Hardline refusals are host-authored JSON, not process output. Everything else the sandbox returns is untrusted. */
function fenceSandboxOutput(backend: string | undefined, command: string, text: string): string {
  if (backend === 'command-hardline') return text;
  const redactionEnv = buildRedactionEnv(process.env);
  return fenceShellOutput(redactToolContent(command, redactionEnv), redactToolContent(text, redactionEnv));
}

function clipEvidenceText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n… truncated (${text.length - maxChars} more chars)`;
}

function workEvidenceDiffCap(): number {
  const rawEnv = process.env.RAW_AGENT_WORK_EVIDENCE_DIFF_MAX_CHARS?.trim();
  const parsed = rawEnv ? Number(rawEnv) : NaN;
  const fallback = 120_000;
  const n = Number.isFinite(parsed) && parsed >= 4096 ? Math.floor(parsed) : fallback;
  return Math.min(n, 2_000_000);
}

function withOsSandboxNote(result: ToolExecutionResult, reason: OsSandboxReason | undefined): ToolExecutionResult {
  if (!reason) return result;
  return {
    ...result,
    content: `${result.content}\n${formatOsSandboxNote(reason)}`,
    metadata: { ...result.metadata, os_sandbox_reason: reason }
  };
}

async function shellExecution(
  request: AgentSandboxExecRequest,
  osSandboxReason?: OsSandboxReason
): Promise<ToolExecutionResult> {
  const result = await executeSandboxWithTimeout(request);
  const aborted = request.signal?.aborted;
  const ok = !aborted && result.code === 0 && result.signal === null && !result.timedOut;
  let output = '(command aborted)';
  if (!aborted) {
    const combined = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
    // P0 return-path redaction: injected/host secret values must not flow back to the model.
    output = combined
      ? fenceSandboxOutput(result.backend, request.command, combined)
      : redactToolContent(
          `(command exited with ${result.code ?? result.signal ?? 'unknown'} and no output)`,
          buildRedactionEnv(process.env)
        );
  }
  const exitCode = result.code ?? 'unknown';
  const signal = result.signal ?? 'none';
  const header = ok ? '' : `[tool_status=failed exit_code=${exitCode} signal=${signal} timed_out=${Boolean(result.timedOut)}]\n`;
  const trailer = ok ? '' : `\n[exit_code=${exitCode}; signal=${signal}]`;
  return withOsSandboxNote({
    ok,
    content: `${header}${output}${trailer}`,
    metadata: {
      exitCode: result.code,
      signal: result.signal,
      ...(result.timedOut ? { timedOut: true } : {}),
      ...(result.backend ? { sandbox_backend: result.backend } : {})
    }
  }, osSandboxReason);
}

function gitCommandError(command: string, result: Omit<SandboxExecResult, 'tier'>): string | undefined {
  if (result.code === 0 && !result.signal && !result.timedOut) return undefined;
  const output = clipEvidenceText(`${result.stdout}\n${result.stderr}`.trim(), 4096);
  return output || `${command} failed (code=${result.code ?? 'unknown'}, signal=${result.signal ?? 'none'}, timed_out=${Boolean(result.timedOut)})`;
}

type WorkEvidenceExecutor = (command: string, timeoutMs: number) => Promise<Omit<SandboxExecResult, 'tier'>>;

async function collectGitWorktreeEvidence(
  execute: WorkEvidenceExecutor,
  includeDiff: boolean,
  diffClip: number
): Promise<Record<string, unknown>> {
  const branch = await execute('git rev-parse --abbrev-ref HEAD', 15_000);
  const head = await execute('git rev-parse --short HEAD', 15_000);
  const status = await execute('git status --porcelain=v1', 120_000);
  let gitError = gitCommandError('git status', status);
  const evidence: Record<string, unknown> = {
    git_branch: branch.code === 0 ? branch.stdout.trim() : `error(code=${branch.code})`,
    git_head_short: head.code === 0 ? head.stdout.trim() : `error(code=${head.code})`,
    git_status_porcelain_lines: gitError ? null : status.stdout.split('\n').filter(Boolean).length,
    git_status_porcelain_clip: clipEvidenceText(gitError ?? status.stdout.trim(), diffClip)
  };

  if (includeDiff) {
    const unstaged = await execute('git diff --stat', 120_000);
    const staged = await execute('git diff --cached --stat', 120_000);
    const unstagedError = gitCommandError('git diff --stat', unstaged);
    const stagedError = gitCommandError('git diff --cached --stat', staged);
    gitError ??= unstagedError ?? stagedError;
    evidence.git_unstaged_diff_stat_clip = clipEvidenceText(unstagedError ?? unstaged.stdout.trim(), diffClip);
    evidence.git_staged_diff_stat_clip = clipEvidenceText(stagedError ?? staged.stdout.trim(), diffClip);
  }
  if (gitError) evidence.git_error = gitError;
  return evidence;
}

async function collectGitEvidence(
  execute: WorkEvidenceExecutor,
  cwd: string,
  includeDiff: boolean,
  diffClip: number
): Promise<Record<string, unknown>> {
  const inside = await execute('LC_ALL=C git rev-parse --is-inside-work-tree', 15_000);
  // Git normally exits 128 outside a worktree; that is valid workspace evidence.
  const outsideRepo = inside.code === 128 && !inside.signal && !inside.timedOut &&
    /^fatal: not a git repository\b/.test(inside.stderr.trim());
  const gitError = outsideRepo ? undefined : gitCommandError('git rev-parse', inside);
  const gitAvailable = !gitError && inside.code === 0 && inside.stdout.trim() === 'true';
  const evidence = { cwd, workspace_root: cwd, git_is_repo: gitAvailable };
  if (gitError) return { ...evidence, git_error: gitError };
  if (gitAvailable) return { ...evidence, ...await collectGitWorktreeEvidence(execute, includeDiff, diffClip) };
  return evidence;
}

/** Background job `result` is raw process output. Fence it; the rest of the record is host-authored. */
function fenceJobResult<T extends { command?: string; result?: string }>(job: T): T {
  if (!job.result) return job;
  const redactionEnv = buildRedactionEnv(process.env);
  return {
    ...job,
    result: fenceShellOutput(redactToolContent(job.command ?? '', redactionEnv), redactToolContent(job.result, redactionEnv))
  };
}

function repoPath(context: RunContext, path: string): string {
  return resolveWorkspacePath(context, path);
}

const IMAGE_FILE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const AUDIO_FILE_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.amr', '.aiff']);
const VIDEO_FILE_EXT = new Set(['.mp4', '.mov', '.webm', '.mkv', '.mpeg', '.mpg', '.m4v']);

function asciiAt(head: Buffer, start: number, end: number): string {
  return head.length >= end ? head.toString('ascii', start, end) : '';
}

function imageMagic(head: Buffer): 'image' | undefined {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image';
  if (asciiAt(head, 0, 4) === 'GIF8') return 'image';
  if (asciiAt(head, 0, 4) === 'RIFF' && asciiAt(head, 8, 12) === 'WEBP') return 'image';
  return undefined;
}

function audioMagic(head: Buffer): 'audio' | undefined {
  if (asciiAt(head, 0, 3) === 'ID3' || asciiAt(head, 0, 4) === 'fLaC' || asciiAt(head, 0, 4) === 'OggS') return 'audio';
  if (asciiAt(head, 0, 4) === 'RIFF' && asciiAt(head, 8, 12) === 'WAVE') return 'audio';
  return undefined;
}

function containerMagic(head: Buffer, ext: string): 'audio' | 'video' | undefined {
  if (asciiAt(head, 4, 8) === 'ftyp') return AUDIO_FILE_EXT.has(ext) ? 'audio' : 'video';
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'video';
  return undefined;
}

function extensionKind(ext: string): 'image' | 'audio' | 'video' | undefined {
  if (IMAGE_FILE_EXT.has(ext)) return 'image';
  if (AUDIO_FILE_EXT.has(ext)) return 'audio';
  if (VIDEO_FILE_EXT.has(ext)) return 'video';
  return undefined;
}

function mediaKindFromHead(head: Buffer, filePath: string): 'image' | 'audio' | 'video' | undefined {
  const ext = extname(filePath).toLowerCase();
  return imageMagic(head) ?? audioMagic(head) ?? containerMagic(head, ext) ?? extensionKind(ext);
}

function mediaReadGuidanceText(kind: 'image' | 'audio' | 'video'): string {
  if (kind === 'image') {
    return 'This is an image file. Do not read it as text. Use vision_analyze for pictures, or read_chat_attachment when it was sent in this chat.';
  }
  if (kind === 'audio') {
    return 'This is an audio file. Do not read it as text. Use read_chat_attachment for the chat attachment. Speech is transcribed into the model view when the active model cannot hear audio.';
  }
  return 'This is a video file. Do not read it as text. Use read_chat_attachment for the chat attachment, or vision_analyze on extracted frames. Do not assume you have watched the video.';
}

async function mediaBinaryGuidance(target: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(target, 'r');
    const head = Buffer.alloc(16);
    await handle.read(head, 0, 16, 0);
    const kind = mediaKindFromHead(head, target);
    return kind ? mediaReadGuidanceText(kind) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** Directories named credentials stay readable. A file with that exact name does not. */
async function readableStat(
  target: string
): Promise<{ ok: true; stat: Awaited<ReturnType<typeof stat>> } | { ok: false; content: string }> {
  if (sensitiveReadRefusal(target, undefined, 'directory')) {
    return { ok: false, content: SENSITIVE_READ_REFUSAL };
  }
  const targetStat = await stat(target);
  if (targetStat.isDirectory() || !sensitiveReadRefusal(target)) return { ok: true, stat: targetStat };
  return { ok: false, content: SENSITIVE_READ_REFUSAL };
}

function externalAiToolsEnabled(): boolean {
  const v = process.env.RAW_AGENT_EXTERNAL_AI_TOOLS?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function notebookToolsEnabled(): boolean {
  const v = process.env.RAW_AGENT_NOTEBOOK_TOOLS?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function a2uiToolsEnabled(): boolean {
  const v = process.env.RAW_AGENT_A2UI_ENABLED?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function parseTodoItems(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) {
    throw new Error('items must be an array');
  }

  let inProgress = 0;
  const parsed = raw.map((item, index) => {
    const record = item as Record<string, unknown>;
    const content = String(record.content ?? '').trim();
    const status = String(record.status ?? 'pending') as TodoItem['status'];
    const activeForm = String(record.activeForm ?? '').trim();

    if (!content) {
      throw new Error(`todo item ${index} is missing content`);
    }
    if (!['pending', 'in_progress', 'completed'].includes(status)) {
      throw new Error(`todo item ${index} has invalid status ${status}`);
    }
    if (!activeForm) {
      throw new Error(`todo item ${index} is missing activeForm`);
    }
    if (status === 'in_progress') {
      inProgress += 1;
    }

    return {
      content,
      status,
      activeForm
    };
  });

  if (inProgress > 1) {
    throw new Error('only one todo may be in_progress');
  }

  return parsed;
}

const EDITABLE_NOTEBOOK_CELL_TYPES = new Set(['code', 'markdown']);

type NotebookCell = { cell_type?: string; source?: string | string[] };

function formatNotebookSource(source: string): string[] {
  const lines = source.split('\n');
  return lines.map((line, i) => (i < lines.length - 1 ? `${line}\n` : line));
}

function isValidNotebookCellIndex(cells: NotebookCell[] | undefined, cellIndex: number): cells is NotebookCell[] {
  return Array.isArray(cells) && cellIndex >= 0 && cellIndex < cells.length;
}

function selectEditableNotebookCell(
  cells: NotebookCell[] | undefined,
  cellIndex: number
): { ok: true; cell: NotebookCell } | { ok: false; content: string } {
  if (!isValidNotebookCellIndex(cells, cellIndex)) {
    return { ok: false, content: 'Invalid cell_index for this notebook' };
  }
  const cell = cells[cellIndex];
  if (!cell) return { ok: false, content: 'Missing cell' };
  if (!EDITABLE_NOTEBOOK_CELL_TYPES.has(String(cell.cell_type))) {
    return { ok: false, content: `Cell ${cellIndex} is not code or markdown` };
  }
  return { ok: true, cell };
}

export function createBuiltinTools(services: RuntimeToolServices, options: { includeDormantCapabilities?: boolean } = {}): ToolContract<any>[] {
  const registeredMachineTools =
    services.stateStore && services.registeredMachines
      ? createRegisteredMachineTools(services.stateStore, services.registeredMachines)
      : [];
  const agentInboxTools = createAgentInboxTools(services.stateStore, services.agentInbox);

  function shellCommandOf(args: { command?: string; verify_command?: string }): string {
    return String(args.command ?? args.verify_command ?? '');
  }

  function defaultDenyContent(context: RunContext, toolName: string, command: string): string | undefined {
    const decision = evaluateDefaultDenyPolicy({
      tool: toolName,
      cwd: primaryWorkspacePath(context),
      workspaceRoots: sandboxWorkspaceRoots(context),
      cwdUntrusted: Boolean((context.session.metadata as Record<string, unknown> | undefined)?.cwdUntrusted),
      inductionText: command,
      command,
      untrustedCorpus: untrustedCorpusFromMessages(services.listSessionMessages?.(context.session.id))
    });
    if (decision.allow) return undefined;
    return decision.reason ?? '[default-deny] blocked';
  }

  function gateShell(context: RunContext, toolName: string, args: { isolation?: unknown; command?: string; verify_command?: string }) {
    const denied = defaultDenyContent(context, toolName, shellCommandOf(args));
    if (denied) return { ok: false as const, content: denied };
    return finishShellGate(context, toolName, args);
  }

  function finishShellGate(context: RunContext, toolName: string, args: { isolation?: unknown }) {
    const decision = decideShellIsolation(args.isolation, shellIsolationAvailability(getAgentSandbox().kind));
    if (!decision.ok) return { ok: false as const, content: decision.message };
    if (
      decision.explicitDirect &&
      resolvePermissionMode(context.session.metadata, process.env) !== 'bypass' &&
      services.directIsolationApproved?.(context.session.id, toolName, args as Record<string, unknown>) !== true
    ) {
      return { ok: false as const, content: DIRECT_ISOLATION_REFUSAL };
    }
    return {
      ok: true as const,
      mode: decision.localMode === 'inherit' ? undefined : decision.localMode,
      osSandboxReason: decision.osSandboxReason
    };
  }

  function forkFacts(context: RunContext): ForkSiblingFileFacts | undefined {
    return services.forkSiblingFileFacts?.(context);
  }

  function forkRefusal(facts: ForkSiblingFileFacts | undefined, absolutePath: string): string | undefined {
    if (!facts) return undefined;
    const decision = decideForkSiblingFileRead(facts, absolutePath);
    if (decision.allow) return undefined;
    switch (decision.kind) {
      case 'sibling-private':
        return SIBLING_FILE_REFUSAL;
      case 'other-bot-private':
        return OTHER_BOT_FILE_REFUSAL;
      default: {
        const unreachable: never = decision;
        return unreachable;
      }
    }
  }

  async function visibleDirectoryLines(directory: string, facts: ForkSiblingFileFacts | undefined): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    const lines: string[] = [];
    for (const entry of entries) {
      if (isVaultMetadataDirName(entry.name)) continue;
      if (forkRefusal(facts, join(directory, entry.name))) continue;
      lines.push(`${entry.isDirectory() ? 'dir' : 'file'} ${entry.name}`);
    }
    return lines;
  }

  /** Read-only `@attachments/...` paths for files sent in this session. Undefined for ordinary paths. */
  const attachmentTarget = (context: RunContext, path: unknown): AttachmentPathResult | undefined => {
    if (!isAttachmentVirtualPath(path)) return undefined;
    if (!services.chatAttachmentStore) return { ok: false, error: 'Attachment storage unavailable.' };
    return resolveAttachmentVirtualPath(context, services.chatAttachmentStore, path);
  };

  function resolveWritableTarget(
    context: RunContext,
    rawPath: string
  ): { ok: true; target: string } | { ok: false; error: string } {
    if (isAttachmentVirtualPath(rawPath)) return { ok: false, error: ATTACHMENT_WRITE_REFUSAL };
    const target = repoPath(context, rawPath);
    const stateRefusal = physicalStateRefusal(context, target, 'write');
    if (stateRefusal) return { ok: false, error: stateRefusal };
    return { ok: true, target };
  }

  function resolveReadFileBounds(
    args: { limit?: number; offset_line?: number },
    isVirtualAttachment: boolean
  ): { limit: number | undefined; offsetLine: number } {
    const explicitLimit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : undefined;
    const limit = explicitLimit ?? (isVirtualAttachment ? 400 : undefined);
    const offsetLine = typeof args.offset_line === 'number' && args.offset_line >= 0 ? args.offset_line : 0;
    return { limit, offsetLine };
  }

  async function formatWorkspaceRootBlock(
    root: { alias: string; path: string; primary?: boolean },
    facts: ForkSiblingFileFacts | undefined
  ): Promise<{ ok: true; block: string } | { ok: false; error: string }> {
    if (sensitiveReadRefusal(root.path, undefined, 'directory')) {
      return { ok: false, error: SENSITIVE_READ_REFUSAL };
    }
    const blocked = forkRefusal(facts, root.path);
    if (blocked) return { ok: false, error: blocked };
    const lines = await visibleDirectoryLines(root.path, facts);
    return { ok: true, block: renderRootHeader(root, lines) };
  }

  function renderRootHeader(
    root: { alias: string; path: string; primary?: boolean },
    lines: string[]
  ): string {
    const label = root.primary ? ' (primary)' : '';
    const body = lines.length ? lines.join('\n') : '(empty)';
    return `@${root.alias}${label}: ${root.path}\n${body}`;
  }

  async function listWorkspaceRoots(context: RunContext, facts: ForkSiblingFileFacts | undefined) {
    const roots = context.workspaceRoots?.length
      ? context.workspaceRoots
      : [{ alias: 'repo', path: primaryWorkspacePath(context), primary: true }];
    const blocks: string[] = [];
    for (const root of roots) {
      const entry = await formatWorkspaceRootBlock(root, facts);
      if (!entry.ok) return { ok: false, content: entry.error };
      blocks.push(entry.block);
    }
    return { ok: true, content: blocks.join('\n\n') };
  }

  async function readBoundedAttachmentWindow(target: string, offsetLine: number, limit: number) {
    const { lines, truncated } = await readBoundedAttachmentLines(target, offsetLine, limit);
    const suffix = truncated ? ' (more below)' : '';
    const endLine = Math.max(offsetLine, offsetLine + lines.length - 1);
    return { ok: true, content: `lines ${offsetLine}-${endLine}${suffix}\n${lines.join('\n')}` };
  }

  async function readRegularFileContent(
    context: RunContext,
    target: string,
    offsetLine: number,
    limit: number | undefined,
    isVirtual: boolean
  ) {
    const guidance = await mediaBinaryGuidance(target);
    if (guidance) return { ok: true, content: guidance };
    if (isVirtual || isAttachmentStorageFile(context, target)) {
      return readBoundedAttachmentWindow(target, offsetLine, limit ?? 400);
    }
    const useWindow = offsetLine > 0 || (limit !== undefined && (await shouldStreamReadFile(target)));
    if (useWindow && limit !== undefined) {
      const { lines, truncated } = await readFileLineRange(target, offsetLine, limit);
      const suffix = truncated ? ' (more below)' : '';
      return { ok: true, content: `lines ${offsetLine}-${offsetLine + lines.length - 1}${suffix}\n${lines.join('\n')}` };
    }
    const content = await readFile(target, 'utf8');
    const lines = content.split('\n');
    const sliceEnd = limit !== undefined ? offsetLine + limit : lines.length;
    const windowed = lines.slice(offsetLine, sliceEnd);
    const moreBelow = sliceEnd < lines.length;
    const header = formatFullReadHeader(offsetLine, windowed.length, lines.length, moreBelow);
    const footer = moreBelow ? `\n... (${lines.length - sliceEnd} more lines)` : '';
    return { ok: true, content: header + windowed.join('\n') + footer };
  }

  function formatFullReadHeader(offsetLine: number, shown: number, total: number, moreBelow: boolean): string {
    if (offsetLine <= 0 && !moreBelow) return '';
    const ofTotal = moreBelow ? ` of ${total}` : '';
    return `lines ${offsetLine}-${offsetLine + shown - 1}${ofTotal}\n`;
  }

  async function resolveReadableTarget(
    context: RunContext,
    rawPath: string,
    facts: ForkSiblingFileFacts | undefined
  ): Promise<
    | { ok: true; target: string; isDirectory: boolean; isVirtual: boolean }
    | { ok: false; error: string }
  > {
    const virtual = attachmentTarget(context, rawPath);
    if (virtual && !virtual.ok) return { ok: false, error: virtual.error };
    const target = virtual ? virtual.absPath : repoPath(context, rawPath);
    if (!virtual) {
      const stateRefusal = physicalStateRefusalForReader(context, target, 'read', facts);
      if (stateRefusal) return { ok: false, error: stateRefusal };
    }
    const readable = await readableStat(target);
    if (!readable.ok) return { ok: false, error: SENSITIVE_READ_REFUSAL };
    const blocked = forkRefusal(facts, target);
    if (blocked) return { ok: false, error: blocked };
    return { ok: true, target, isDirectory: readable.stat.isDirectory(), isVirtual: Boolean(virtual) };
  }

  async function readDirectorySlice(
    target: string,
    facts: ForkSiblingFileFacts | undefined,
    limit: number | undefined
  ) {
    const lines = await visibleDirectoryLines(target, facts);
    const sliced =
      limit && lines.length > limit ? [...lines.slice(0, limit), `... (${lines.length - limit} more entries)`] : lines;
    return { ok: true, content: sliced.join('\n') || '(empty directory)' };
  }

  const readFileTool: ToolContract<{ path?: string; limit?: number; offset_line?: number; machineId?: string }> = {
    name: 'read_file',
    description:
      'Read a file or list the current workspace directory. For large files use offset_line + limit to read a line window without loading the whole file. Directory listings omit Obsidian-style metadata folders (.obsidian, .trash). Optional machineId (from list_machines) reads on a personal registered machine via RegisteredMachinePort — not Factory SSH.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        limit: { type: 'number' },
        offset_line: { type: 'number', description: '0-based start line when reading a file' },
        machineId: {
          type: 'string',
          description:
            'Optional personal registered machine id from list_machines. When set, reads on that machine via RegisteredMachinePort (not Factory SSH).'
        }
      }
    },
    approvalMode: 'auto',
    sideEffectLevel: 'none',
    effectClass: 'read',
    replay: 'safe',
    ptc: { kind: 'read' },
    needsApproval: (_context, args) => Boolean(args?.machineId),
    async execute(context, args) {
      const routed = await executeOnRegisteredMachine(
        services.stateStore,
        services.registeredMachines,
        context.session,
        args.machineId,
        'read',
        args as Record<string, unknown>
      );
      if (routed) return routed;
      const facts = forkFacts(context);
      if (!args.path) return listWorkspaceRoots(context, facts);

      const resolved = await resolveReadableTarget(context, args.path, facts);
      if (!resolved.ok) return { ok: false, content: resolved.error };
      const { limit, offsetLine } = resolveReadFileBounds(args, resolved.isVirtual);
      if (resolved.isDirectory) return readDirectorySlice(resolved.target, facts, limit);
      return readRegularFileContent(context, resolved.target, offsetLine, limit, resolved.isVirtual);
    }
  };

  async function grepAttachment(
    context: RunContext,
    args: { pattern: string; glob?: string; max_matches?: number; context_lines?: number },
    virtual: AttachmentPathResult
  ) {
    if (!virtual.ok) return { ok: false, content: virtual.error };
    const isDir = (await stat(virtual.absPath)).isDirectory();
    const result = await runWorkspaceGrep({
      cwd: isDir ? virtual.absPath : dirname(virtual.absPath),
      pattern: args.pattern,
      glob: isDir ? args.glob : basename(virtual.absPath),
      maxMatches: typeof args.max_matches === 'number' && args.max_matches > 0 ? args.max_matches : 50,
      contextLines: typeof args.context_lines === 'number' && args.context_lines >= 0 ? args.context_lines : 0
    });
    void context;
    return { ok: result.ok, content: result.content };
  }

  const grepFilesTool: ToolContract<{
    pattern: string;
    glob?: string;
    path?: string;
    max_matches?: number;
    context_lines?: number;
  }> = {
    name: 'grep_files',
    description: 'Search file contents under the workspace with ripgrep or grep. Optional path may be an @attachments/<id>/original or @attachments/<id>/derived/... read-only path for files sent in this chat.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        glob: { type: 'string' },
        path: { type: 'string', description: 'Only @attachments/... virtual paths are supported here.' },
        max_matches: { type: 'number' },
        context_lines: { type: 'number' }
      },
      required: ['pattern']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    effectClass: 'read',
    replay: 'safe',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const virtual = attachmentTarget(context, args.path);
      if (virtual) return grepAttachment(context, args, virtual);
      const facts = forkFacts(context);
      const roots = sandboxWorkspaceRoots(context);
      const max = typeof args.max_matches === 'number' && args.max_matches > 0 ? args.max_matches : 50;
      const ctx = typeof args.context_lines === 'number' && args.context_lines >= 0 ? args.context_lines : 0;
      const visible = (content: string, cwd: string) =>
        filterAttachmentGrepOutput(context, facts ? filterGrepContent(content, facts, cwd) : content, cwd, facts);
      if (roots.length <= 1) {
        const cwd = roots[0] ?? primaryWorkspacePath(context);
        const blocked = forkRefusal(facts, cwd);
        if (blocked) return { ok: false, content: blocked };
        const result = await runWorkspaceGrep({
          cwd,
          pattern: args.pattern,
          glob: args.glob,
          maxMatches: max,
          contextLines: ctx
        });
        return { ok: result.ok, content: visible(result.content, cwd) };
      }
      const chunks: string[] = [];
      let ok = true;
      for (const root of roots) {
        const blocked = forkRefusal(facts, root);
        if (blocked) {
          ok = false;
          chunks.push(`[${root}]\n${blocked}`);
          continue;
        }
        const result = await runWorkspaceGrep({
          cwd: root,
          pattern: args.pattern,
          glob: args.glob,
          maxMatches: max,
          contextLines: ctx
        });
        if (!result.ok) ok = false;
        chunks.push(`[${root}]\n${visible(result.content, root)}`);
      }
      return { ok, content: chunks.join('\n\n') };
    }
  };

  function allowGlobCandidate(
    context: RunContext,
    facts: ForkSiblingFileFacts | undefined,
    absPath: string
  ): boolean {
    if (forkRefusal(facts, absPath)) return false;
    return physicalStateRefusalForReader(context, absPath, 'read', facts) === undefined;
  }

  async function globAttachment(context: RunContext, args: { pattern: string; max_results?: number }) {
    const split = splitVirtualGlob(args.pattern);
    const virtual = attachmentTarget(context, split.dir);
    if (!virtual?.ok) return { ok: false, content: virtual?.error ?? 'Invalid @attachments path.' };
    const isDir = (await stat(virtual.absPath)).isDirectory();
    const facts = forkFacts(context);
    return globWorkspaceFiles({
      cwd: isDir ? virtual.absPath : dirname(virtual.absPath),
      pattern: isDir ? split.pattern || '*' : basename(virtual.absPath),
      maxResults: args.max_results,
      isPathAllowed: (absPath) => allowGlobCandidate(context, facts, absPath)
    });
  }

  const globFilesTool: ToolContract<{ pattern: string; max_results?: number }> = {
    name: 'glob_files',
    description:
      'List file paths under the workspace matching a glob pattern (Node built-in glob). Skips `.git`, `node_modules`, `.obsidian`, `.trash` path segments (Obsidian vault / deps noise). Use instead of bash find for simple discovery.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern relative to workspace root, e.g. **/*.ts' },
        max_results: { type: 'number' }
      },
      required: ['pattern']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    effectClass: 'read',
    replay: 'safe',
    ptc: { kind: 'read' },
    async execute(context, args) {
      if (isAttachmentVirtualPath(args.pattern)) return globAttachment(context, args);
      const facts = forkFacts(context);
      const isPathAllowed = (absPath: string) => allowGlobCandidate(context, facts, absPath);
      const roots = sandboxWorkspaceRoots(context);
      if (roots.length <= 1) {
        return globWorkspaceFiles({
          cwd: roots[0] ?? primaryWorkspacePath(context),
          pattern: args.pattern,
          maxResults: args.max_results,
          isPathAllowed
        });
      }
      const chunks: string[] = [];
      let ok = true;
      for (const root of roots) {
        const result = await globWorkspaceFiles({
          cwd: root,
          pattern: args.pattern,
          maxResults: args.max_results,
          isPathAllowed
        });
        if (!result.ok) ok = false;
        chunks.push(`[${root}]\n${result.content}`);
      }
      return { ok, content: chunks.join('\n\n') };
    }
  };

  const webFetchTool: ToolContract<{ url: string }> = {
    name: 'web_fetch',
    description:
      'HTTP GET a public URL and return text (size-capped; blocks private IPs unless RAW_AGENT_WEB_FETCH_ALLOW_PRIVATE=1). Honors Content-Type charset and HTML <meta charset> when the header omits it. Heavy JS/canvas UIs may still need a user screenshot + vision_analyze for reliable visual grounding.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' }
      },
      required: ['url']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'system',
    ptc: { kind: 'read' },
    needsApproval: () => false,
    async execute(_context, args) {
      const maxBytes = Number(process.env.RAW_AGENT_WEB_FETCH_MAX_BYTES);
      const r = await fetchUrlText({
        url: args.url,
        maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : undefined,
        allowPrivateHosts: webFetchAllowsPrivate(),
        allowProxyFakeIp: resolveProxyFakeIpMode(services.webSearchSettingsStore, process.env)
      });
      if (!r.ok) return { ok: false, content: r.content };
      return {
        ok: true,
        content: fenceExternalContent({ source: 'web_fetch', label: args.url, body: r.content })
      };
    }
  };

  const webSearchTool: ToolContract<{ query: string }> = {
    name: 'web_search',
    description:
      'Search the public web via the Lab-configured URL template (must contain {query}). Not offered when unconfigured.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' }
      },
      required: ['query']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'system',
    ptc: { kind: 'read' },
    needsApproval: () => false,
    async execute(_context, args) {
      const template = resolveWebSearchTemplate(services.webSearchSettingsStore, process.env);
      if (!template) {
        return { ok: false, content: WEB_SEARCH_NOT_CONFIGURED };
      }
      const r = await webSearchFromEnv(process.env, {
        query: args.query,
        templateUrl: template,
        settingsStore: services.webSearchSettingsStore,
        allowProxyFakeIp: resolveProxyFakeIpMode(services.webSearchSettingsStore, process.env)
      });
      if (!r.ok) return { ok: false, content: r.content };
      return {
        ok: true,
        content: fenceExternalContent({ source: 'web_fetch', label: args.query, body: r.content })
      };
    }
  };

  const visionAnalyzeTool: ToolContract<{ asset_ids: string[]; prompt: string }> = {
    name: 'vision_analyze',
    description:
      'Run the configured VL model on one or more session image assets (ids from user messages / image parts). Use for OCR, UI description, diagram reading.',
    inputSchema: {
      type: 'object',
      properties: {
        asset_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Image asset ids belonging to the current session'
        },
        prompt: { type: 'string', description: 'What to extract or answer about the image(s)' }
      },
      required: ['asset_ids', 'prompt']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const text = await services.visionAnalyze({
        sessionId: context.session.id,
        assetIds: args.asset_ids,
        prompt: args.prompt,
        signal: context.abortSignal
      });
      return { ok: true, content: text };
    }
  };

  const spillToolResultTool: ToolContract<{ content: string; label?: string }> = {
    name: 'spill_tool_result',
    description:
      'Write large text under .agent-spills/<sessionId>/ in the workspace (or repo) so read_file can paginate with offset_line/limit.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string' },
        label: { type: 'string' }
      },
      required: ['content']
    },
    approvalMode: 'never',
    sideEffectLevel: 'workspace',
    async execute(context, args) {
      const root = primaryWorkspacePath(context);
      const relDir = join('.agent-spills', context.session.id);
      const dir = join(root, relDir);
      await mkdir(dir, { recursive: true });
      const name = `${args.label ?? 'spill'}-${Date.now()}.txt`;
      const relPath = join(relDir, name).replace(/\\/g, '/');
      await writeFile(join(dir, name), args.content, 'utf8');
      return {
        ok: true,
        content: `Spilled ${args.content.length} bytes. Use read_file with path "${relPath}" and offset_line/limit for chunks.`
      };
    }
  };

  const retrieveToolResultTool: ToolContract<{
    message_id?: string;
    part?: number;
    seq?: number;
    stub?: string;
  }> = {
    name: 'retrieve_tool_result',
    description:
      'Read the stored (full) tool_result for THIS session by the address on a micro-compact stub (msg= / part= / seq=). Use when a previous tool output was dropped from context. Read-only; cannot access other sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        message_id: { type: 'string', description: 'Session message id from the stub (msg=…)' },
        part: { type: 'number', description: 'tool_result part index (default 0)' },
        seq: { type: 'number', description: 'Optional WAL seq from the stub' },
        stub: { type: 'string', description: 'Paste the whole [previous: used …] stub line' }
      }
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      if (!services.listSessionMessages) {
        return { ok: false, content: 'Stored transcript is not available in this host.' };
      }
      const lookup = resolveToolResultLookup({
        messageId: typeof args.message_id === 'string' ? args.message_id.trim() : undefined,
        partIndex: typeof args.part === 'number' && Number.isFinite(args.part) ? args.part : undefined,
        seq: typeof args.seq === 'number' && Number.isFinite(args.seq) ? args.seq : undefined,
        stub: typeof args.stub === 'string' ? args.stub : undefined
      });
      if (!lookup.messageId && lookup.seq === undefined && !lookup.stub) {
        return { ok: false, content: 'Provide message_id, seq, or stub from the dropped-output placeholder.' };
      }
      const found = retrieveStoredToolResult(services.listSessionMessages(context.session.id), lookup);
      if (!found) {
        return { ok: false, content: 'No stored tool_result for that address in this session.' };
      }
      return { ok: true, content: found.content };
    }
  };

  const memoryTools = createMemoryTools(services as ExtendedMemoryToolServices);

  const writeFileTool: ToolContract<{ path: string; content: string }> = {
    name: 'write_file',
    description: 'Write a file relative to the workspace root.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' }
      },
      required: ['path', 'content']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'workspace',
    effectClass: 'workspace_fs',
    replay: 'unsafe',
    async execute(context, args) {
      const writable = resolveWritableTarget(context, args.path);
      if (!writable.ok) return { ok: false, content: writable.error };
      const target = writable.target;
      let created = false;
      try {
        await stat(target);
      } catch {
        created = true;
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, args.content, 'utf8');
      if (created) services.noteForkSiblingWrite?.(context, target);
      await persistCloudFolderAfterWrite(context, target);
      return {
        ok: true,
        content: `Wrote ${args.content.length} bytes to ${args.path}`
      };
    }
  };

  const editFileTool: ToolContract<{ path: string; oldText: string; newText: string; replace_all?: boolean }> = {
    name: 'edit_file',
    description:
      'Replace oldText in a file. oldText must match exactly once. Pass replace_all to replace every non-overlapping match. Does not write when the match is missing or ambiguous.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        oldText: { type: 'string' },
        newText: { type: 'string' },
        replace_all: { type: 'boolean', description: 'Replace every non-overlapping match. Default false, which requires exactly one match.' }
      },
      required: ['path', 'oldText', 'newText']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'workspace',
    effectClass: 'workspace_fs',
    replay: 'unsafe',
    async execute(context, args) {
      const oldText = args.oldText ?? '';
      if (!oldText) {
        return { ok: false, content: 'oldText must not be empty' };
      }
      const writable = resolveWritableTarget(context, args.path);
      if (!writable.ok) return { ok: false, content: writable.error };
      const target = writable.target;
      const original = await readFile(target, 'utf8');
      const count = countNonOverlapping(original, oldText);
      if (count === 0) {
        return { ok: false, content: `Text not found in ${args.path}` };
      }
      if (args.replace_all !== true && count !== 1) {
        return {
          ok: false,
          content: `oldText matched ${count} times in ${args.path}. Pass replace_all: true to replace every match, or include more surrounding context so it matches once.`
        };
      }
      const next = args.replace_all === true ? original.split(oldText).join(args.newText) : original.replace(oldText, args.newText);
      await writeFile(target, next, 'utf8');
      await persistCloudFolderAfterWrite(context, target);
      return {
        ok: true,
        content: args.replace_all === true ? `Edited ${count} matches in ${args.path}` : `Edited ${args.path}`
      };
    }
  };

  const bashTool: ToolContract<{ command: string; timeout_ms?: number; isolation?: string; machineId?: string }> = {
    name: 'bash',
    description:
      'Run a shell command inside the workspace root. Optional timeout_ms (default from env RAW_AGENT_BASH_TIMEOUT_MS). Optional isolation is honored when the saved mode is Auto; omit it to follow the saved mode. Auto uses the strongest available. Optional machineId (from list_machines) runs on a personal registered machine via RegisteredMachinePort — never Factory SSH.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout_ms: { type: 'number' },
        isolation: isolationInputSchema(),
        machineId: {
          type: 'string',
          description:
            'Optional personal registered machine id from list_machines. When set, command runs on that machine (RegisteredMachinePort), not local sandbox and not Factory SSH.'
        }
      },
      required: ['command']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'workspace',
    effectClass: 'workspace_fs',
    replay: 'unsafe',
    needsApproval(_context, args) {
      return shellArgsNeedApproval('bash', args, shellIsolationAvailability(getAgentSandbox().kind));
    },
    async execute(context, args) {
      {
        const routed = await executeOnRegisteredMachine(
          services.stateStore,
          services.registeredMachines,
          context.session,
          args.machineId,
          'shell',
          args as Record<string, unknown>
        );
        if (routed) return routed;
      }
      const denied = commandHardlineToolResult(String(args.command ?? ''));
      if (denied) return denied;
      const gated = gateShell(context, 'bash', args);
      if (!gated.ok) return { ok: false, content: gated.content };
      const envDefault = Number(process.env.RAW_AGENT_BASH_TIMEOUT_MS);
      const timeoutMs =
        typeof args.timeout_ms === 'number' && args.timeout_ms > 0
          ? args.timeout_ms
          : Number.isFinite(envDefault) && envDefault > 0
            ? envDefault
            : 120_000;
      return withAttachmentIsolation(context.stateDir, () =>
        shellExecution({
          command: args.command,
          cwd: primaryWorkspacePath(context),
          timeoutMs,
          signal: context.abortSignal,
          sessionId: context.session.id,
          workspace: sandboxWorkspaceRoots(context),
          allowNetwork: true,
          ...(gated.mode ? { isolation: gated.mode } : {})
        }, gated.osSandboxReason));
    }
  };

  const workEvidenceTool: ToolContract<{
    verify_command?: string;
    verify_timeout_ms?: number;
    include_diff_stat?: boolean;
    isolation?: string;
  }> = {
    name: 'work_evidence',
    description:
      'Collect verifiable evidence of local changes before claiming completion: git branch/revision, porcelain status line count, unstaged/staged diff stats (read-only git), and optionally run a verification command with its exit code surfaced explicitly (use for npm test/build, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        verify_command: {
          type: 'string',
          description: 'Optional shell command to run in the workspace root (e.g. pnpm run test); stdout/stderr and exit_code are included in the payload.'
        },
        verify_timeout_ms: { type: 'number' },
        include_diff_stat: {
          type: 'boolean',
          description: 'When false, skip unstaged/staged git diff --stat sections (still collects status porcelain). Default true.'
        },
        isolation: isolationInputSchema()
      }
    },
    approvalMode: 'auto',
    sideEffectLevel: 'workspace',
    effectClass: 'workspace_fs',
    replay: 'unsafe',
    needsApproval(_context, args) {
      return shellArgsNeedApproval('work_evidence', args, shellIsolationAvailability(getAgentSandbox().kind));
    },
    async execute(context, args) {
      const gated = gateShell(context, 'work_evidence', args);
      if (!gated.ok) return { ok: false, content: gated.content };
      const cwd = primaryWorkspacePath(context);
      const sessionId = context.session.id;
      const signal = context.abortSignal;
      const diffClip = workEvidenceDiffCap();
      const includeDiff = args.include_diff_stat !== false;
      const workspace = sandboxWorkspaceRoots(context);

      const execEvidence = async (command: string, timeoutMs: number) =>
        withAttachmentIsolation(context.stateDir, () => executeSandboxWithTimeout({
          command,
          cwd,
          workspace,
          timeoutMs,
          signal,
          sessionId,
          allowNetwork: true,
          ...(gated.mode ? { isolation: gated.mode } : {})
        }));

      const evidence = await collectGitEvidence(execEvidence, cwd, includeDiff, diffClip);
      const verifyCmd = String(args.verify_command ?? '').trim();
      let ok = !evidence.git_error;
      if (verifyCmd) {
        const envDefault = Number(process.env.RAW_AGENT_BASH_TIMEOUT_MS);
        const timeoutMs =
          typeof args.verify_timeout_ms === 'number' && args.verify_timeout_ms > 0
            ? args.verify_timeout_ms
            : Number.isFinite(envDefault) && envDefault > 0
              ? envDefault
              : 120_000;
        const vr = await execEvidence(verifyCmd, timeoutMs);
        const vc = vr.code;
        const verifyFailed = typeof vc !== 'number' || vc !== 0 || Boolean(vr.signal) || Boolean(vr.timedOut);
        ok = !verifyFailed;
        evidence.verify = {
          command: verifyCmd,
          exit_code: vc,
          signal: vr.signal,
          ...(vr.timedOut ? { timed_out: true } : {}),
          stdout_clip: fenceSandboxOutput(vr.backend, verifyCmd, clipEvidenceText(vr.stdout.trim(), diffClip)),
          stderr_clip: fenceSandboxOutput(vr.backend, verifyCmd, clipEvidenceText(vr.stderr.trim(), diffClip)),
          sandbox_backend: vr.backend
        };
      }

      if (gated.osSandboxReason) evidence.os_sandbox_note = formatOsSandboxNote(gated.osSandboxReason);
      return { ok, content: `${JSON.stringify(evidence, null, 2)}\n` };
    }
  };

  const todoWriteTool: ToolContract<{ items: TodoItem[] }> = {
    name: 'TodoWrite',
    description: 'Update the session todo list.',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: {
          type: 'object', properties: {
            content: {type:'string',minLength:1},
            status: {type:'string',enum:['pending','in_progress','completed']},
            activeForm: {type:'string',minLength:1,description:'Present-tense activity label; required for every item.'}
          }, required:['content','status','activeForm'], additionalProperties:false
        }, description:'At most one item may be in_progress.' }
      },
      required: ['items']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      const items = parseTodoItems(args.items);
      const updated = await services.updateTodo(context.session.id, items);
      const lines = updated.map((item) => {
        const marker = item.status === 'completed' ? '[x]' : item.status === 'in_progress' ? '[>]' : '[ ]';
        const suffix = item.status === 'in_progress' ? ` <- ${item.activeForm}` : '';
        return `${marker} ${item.content}${suffix}`;
      });
      return {
        ok: true,
        content: lines.join('\n')
      };
    }
  };

  const searchSkillsTool: ToolContract<{ query: string; limit?: number }> = {
    name: 'search_skills',
    description:
      'Search the skill catalog by a short query (name, description, body). Returns ranked names to pass to load_skill. Use this when the prompt does not list skills (lazy disclosure) or when you need a skill not in the shortlist.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number', description: 'Max hits (1–20, default 8)' }
      },
      required: ['query']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const { content } = await services.searchSkills(args.query, context.session.id, args.limit);
      return {
        ok: true,
        content
      };
    }
  };

  const loadSkillTool: ToolContract<{ name: string }> = {
    name: 'load_skill',
    description:
      'Load a relevant skill by exact name or id. Prefer a small number of useful workflows over front-loading reference text. Search unlisted skills with search_skills first; your own enabled Bot skills can be loaded directly. Visibility and allowlists still apply.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' }
      },
      required: ['name']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      const result = await services.loadSkill(args.name, context.session.id);
      if (!result.content) {
        return {
          ok: false,
          content: result.error ?? `Unknown skill ${args.name}`
        };
      }
      const loaded = noteLoadedSkill(
        context.session.id,
        args.name,
        { requiredSkills: result.requiredSkills ?? result.manifest?.requiredSkills },
        context.session.metadata,
        services.stateStore
      );
      if (result.manifest) noteActiveSkillManifest(context.session.id, result.manifest);
      context.session.metadata = {
        ...(context.session.metadata ?? {}),
        loadedSkillNames: loaded,
        ...(result.manifest
          ? { activeSkillManifests: manifestsForSession(context.session.id, context.session.metadata) }
          : {})
      };
      return { ok: true, content: result.content };
    }
  };

  const taskCreateTool: ToolContract<{
    title: string;
    description?: string;
    blockedBy?: string[];
    ownerAgentId?: string;
  }> = {
    name: 'task_create',
    description: 'Create a persistent task.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        blockedBy: { type: 'array', items: { type: 'string' } },
        ownerAgentId: { type: 'string' }
      },
      required: ['title']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      const task = await services.createTask({
        title: args.title,
        description: args.description,
        blockedBy: args.blockedBy,
        ownerAgentId: args.ownerAgentId,
        sessionId: context.session.id,
        parentTaskId: context.task?.id
      });
      return {
        ok: true,
        content: JSON.stringify(task, null, 2)
      };
    }
  };

  const taskGetTool: ToolContract<{ taskId: string }> = {
    name: 'task_get',
    description: 'Fetch one task by id.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }
      },
      required: ['taskId']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(_context, args) {
      const task = await services.getTask(args.taskId);
      return {
        ok: Boolean(task),
        content: task ? JSON.stringify(task, null, 2) : `Task ${args.taskId} not found`
      };
    }
  };

  const taskUpdateTool: ToolContract<{
    taskId: string;
    status?: TaskRecord['status'];
    ownerAgentId?: string;
    blockedBy?: string[];
    metadata?: Record<string, unknown>;
  }> = {
    name: 'task_update',
    description:
      'Update task status, owner, dependencies, or metadata (metadata merges with existing keys). Use metadata.harnessSprint* for sprint contract workflow.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        status: { type: 'string' },
        ownerAgentId: { type: 'string' },
        blockedBy: { type: 'array', items: { type: 'string' } },
        metadata: { type: 'object', description: 'Shallow-merged into existing task metadata' }
      },
      required: ['taskId']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(_context, args) {
      const task = await services.updateTask(args.taskId, {
        status: args.status,
        ownerAgentId: args.ownerAgentId,
        blockedBy: args.blockedBy,
        metadata: args.metadata
      });
      return {
        ok: true,
        content: JSON.stringify(task, null, 2)
      };
    }
  };

  const taskListTool: ToolContract<Record<string, never>> = {
    name: 'task_list',
    description: 'List all tasks.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute() {
      const tasks = await services.listTasks();
      return {
        ok: true,
        content: tasks.length > 0 ? JSON.stringify(tasks, null, 2) : 'No tasks.'
      };
    }
  };

  const spawnSubagentTool: ToolContract<{
    prompt: string;
    role?: string;
    allowed_tools?: string[];
    model?: string;
    min_confidence?: number;
  }> = {
    name: 'spawn_subagent',
    description:
      'Run a clean-context subagent and return its summary only. role maps to builtin agents: research→researcher, implement→implementer, review→reviewer, planner→planner, generator→generator, evaluator→evaluator; otherwise uses the parent agent. Optional allowed_tools / min_confidence for review gates.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        role: {
          type: 'string',
          description:
            'Optional: research | implement | review | planner | generator | evaluator (harness roles) or omit to inherit parent agent'
        },
        allowed_tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tool name allowlist for the child session'
        },
        model: { type: 'string', description: 'Optional model override hint for the child' },
        min_confidence: {
          type: 'number',
          description: 'For review/evaluator: require confidence: N line; flag if below threshold (default 80)'
        }
      },
      required: ['prompt']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      const spawnArgs = {
        allowedTools: args.allowed_tools,
        model: args.model,
        minConfidence: args.min_confidence
      };
      if (services.spawnSubagentOutcome) {
        return services.spawnSubagentOutcome(context, args.prompt, args.role, spawnArgs);
      }
      return {
        ok: true,
        content: await services.spawnSubagent(context, args.prompt, args.role, spawnArgs)
      };
    }
  };

  const spawnTeammateTool: ToolContract<{ name: string; role: string; prompt: string }> = {
    name: 'spawn_teammate',
    description:
      'Create a persistent teammate session that can continue in the background. If the result has blocked=true the teammate is waiting for human approval (ids and remediation included); do not spawn a duplicate.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        role: { type: 'string' },
        prompt: { type: 'string' }
      },
      required: ['name', 'role', 'prompt']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      const input = { name: args.name, role: args.role, prompt: args.prompt };
      if (services.spawnTeammateOutcome) {
        return services.spawnTeammateOutcome(context, input);
      }
      return { ok: true, content: await services.spawnTeammate(context, input) };
    }
  };

  const listTeamTool: ToolContract<Record<string, never>> = {
    name: 'list_team',
    description: 'List registered agents and teammates.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute() {
      const agents = await services.listAgents();
      return {
        ok: true,
        content: JSON.stringify(agents, null, 2)
      };
    }
  };

  const sendMessageTool: ToolContract<{
    toAgentId: string;
    content: string;
    type?: string;
    correlationId?: string;
  }> = {
    name: 'send_message',
    description: 'Send a mailbox message to another agent.',
    inputSchema: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string' },
        content: { type: 'string' },
        type: { type: 'string' },
        correlationId: { type: 'string' }
      },
      required: ['toAgentId', 'content']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context, args) {
      const mail = await services.sendMail(context, args);
      return {
        ok: true,
        content: JSON.stringify(mail, null, 2)
      };
    }
  };

  const readInboxTool: ToolContract<Record<string, never>> = {
    name: 'read_inbox',
    description: 'Read pending mailbox messages for the current agent.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(context) {
      const mail = await services.readInbox(context.agent.id);
      return {
        ok: true,
        content: mail.length > 0 ? JSON.stringify(mail, null, 2) : 'Inbox empty.'
      };
    }
  };

  const bgRunTool: ToolContract<{ command: string; isolation?: string }> = {
    name: 'bg_run',
    description:
      'Run a long command in the background. Under an active Goal or Routine, the host parks a durable wait when the job starts (hostParked/waitId in the result) and ends this tool turn — do not call wait_for again for that job, and do not cron/sleep/poll. Outside Goal/Routine, wait yourself with bg_check. Process exit is not verified delivery. Optional isolation is honored when the saved mode is Auto; omit it to follow the saved mode. Auto uses the strongest available.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        isolation: isolationInputSchema()
      },
      required: ['command']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'workspace',
    effectClass: 'workspace_fs',
    replay: 'unsafe',
    needsApproval(_context, args) {
      return shellArgsNeedApproval('bg_run', args, shellIsolationAvailability(getAgentSandbox().kind));
    },
    async execute(context, args) {
      const denied = commandHardlineToolResult(String(args.command ?? ''));
      if (denied) return denied;
      const gated = gateShell(context, 'bg_run', args);
      if (!gated.ok) return { ok: false, content: gated.content };
      const job = await withAttachmentIsolation(context.stateDir, () =>
        services.startBackgroundJob(context.session.id, args.command, { isolation: args.isolation }));
      const payload = gated.osSandboxReason
        ? { ...job, os_sandbox_note: formatOsSandboxNote(gated.osSandboxReason) }
        : job;
      return {
        ok: true,
        content: JSON.stringify(fenceJobResult(payload), null, 2)
      };
    }
  };

  const bgCheckTool: ToolContract<{ jobId?: string }> = {
    name: 'bg_check',
    description: 'Check one background job or list all of them.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' }
      }
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      if (args.jobId) {
        const job = await services.getBackgroundJob(args.jobId);
        return {
          ok: Boolean(job && job.status !== 'error'),
          content: job ? JSON.stringify(fenceJobResult(job), null, 2) : `Background job ${args.jobId} not found`
        };
      }

      const jobs = await services.listBackgroundJobs(context.session.id);
      return {
        ok: true,
        content: jobs.length > 0 ? JSON.stringify(jobs.map(fenceJobResult), null, 2) : 'No background jobs.'
      };
    }
  };

  async function listAttachmentPath(context: RunContext, path: string) {
    const store = services.chatAttachmentStore;
    if (!store) return { ok: false, content: 'Attachment storage unavailable.' };
    if (path.replace(/\/+$/, '') === '@attachments') {
      const sent = store.listSentAttachments(context.session.id).map((a) => ({ ...a, path: `@attachments/${a.id}/original` }));
      return { ok: true, content: JSON.stringify(sent, null, 2) };
    }
    const virtual = resolveAttachmentVirtualPath(context, store, path);
    if (!virtual.ok) return { ok: false, content: virtual.error };
    const info = await stat(virtual.absPath);
    if (!info.isDirectory()) return { ok: true, content: `${path} (${info.size} bytes)` };
    const entries = await readdir(virtual.absPath, { withFileTypes: true });
    return { ok: true, content: entries.map((e) => `${e.isDirectory() ? 'dir ' : 'file'} ${e.name}`).join('\n') || '(empty)' };
  }

  const workspaceListTool: ToolContract<{ path?: string }> = {
    name: 'workspace_list',
    description: 'List active task workspaces. Pass path "@attachments" to list files sent in this chat, or "@attachments/<id>" / "@attachments/<id>/derived" to list their read-only files.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Only @attachments virtual paths are supported.' }
      }
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    ptc: { kind: 'read' },
    async execute(context, args) {
      if (isAttachmentVirtualPath(args?.path)) return listAttachmentPath(context, args.path);
      const workspaces = await services.listWorkspaces();
      return {
        ok: true,
        content: workspaces.length > 0 ? JSON.stringify(workspaces, null, 2) : 'No workspaces.'
      };
    }
  };

  const harnessWriteSpecTool: ToolContract<{
    kind: HarnessWriteSpecKind;
    content: string;
  }> = {
    name: 'harness_write_spec',
    description: `Write a structured harness artifact under ${HARNESS_ARTIFACT_DIR}/ (${HARNESS_ARTIFACT_FILES.productSpec}, ${HARNESS_ARTIFACT_FILES.requirementsBacklog}, ${HARNESS_ARTIFACT_FILES.sprintContract}, ${HARNESS_ARTIFACT_FILES.evaluatorFeedback}) for handoffs across compaction or subagents.`,
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['product_spec', 'requirements_backlog', 'sprint_contract', 'evaluator_feedback'],
          description:
            'Which artifact to write: product_spec (high-level outcomes), requirements_backlog (numbered testable requirements incl. NFR/UX), sprint_contract (one sprint scope + acceptance), evaluator_feedback (QA findings)'
        },
        content: { type: 'string', description: 'Full markdown body' }
      },
      required: ['kind', 'content']
    },
    approvalMode: 'never',
    sideEffectLevel: 'workspace',
    async execute(context, args) {
      const path = await services.harnessWriteSpec(context, {
        kind: args.kind,
        content: args.content
      });
      return {
        ok: true,
        content: `Wrote ${path}`
      };
    }
  };

  const recordSummaryTool: ToolContract<{ message: string }> = {
    name: 'record_summary',
    description: 'Create a summary artifact.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' }
      },
      required: ['message']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(_context, args) {
      return {
        ok: true,
        content: args.message,
        artifacts: [
          {
            kind: 'summary',
            label: 'summary',
            value: args.message
          }
        ]
      };
    }
  };

  const lspRequestTool: ToolContract<{ method: string; params?: Record<string, unknown> }> = {
    name: 'lsp_request',
    description:
      'Send a single LSP request after initialize (requires RAW_AGENT_LSP_ENABLED=1 and RAW_AGENT_LSP_COMMAND JSON with command/args).',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string' },
        params: { type: 'object' }
      },
      required: ['method']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'system',
    needsApproval: () => true,
    async execute(_context, args) {
      const cfg = parseLspConfigFromEnv(process.env);
      if (!cfg) {
        return {
          ok: false,
          content: 'LSP disabled. Set RAW_AGENT_LSP_ENABLED=1 and RAW_AGENT_LSP_COMMAND={"command":"...","args":[]}.'
        };
      }
      try {
        const text = await lspSendRequest(cfg, args.method, args.params ?? {});
        return { ok: true, content: text };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { ok: false, content: msg };
      }
    }
  };

  const notebookEditTool: ToolContract<{ path: string; cell_index: number; source: string }> = {
    name: 'notebook_edit',
    description:
      'Edit one code/markdown cell in a Jupyter .ipynb file (nbformat). Requires RAW_AGENT_NOTEBOOK_TOOLS=1.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Notebook path relative to workspace' },
        cell_index: { type: 'number', description: '0-based cell index' },
        source: { type: 'string', description: 'New cell source text' }
      },
      required: ['path', 'cell_index', 'source']
    },
    approvalMode: 'auto',
    sideEffectLevel: 'workspace',
    effectClass: 'workspace_fs',
    replay: 'unsafe',
    async execute(context, args) {
      const writable = resolveWritableTarget(context, args.path);
      if (!writable.ok) return { ok: false, content: writable.error };
      const target = writable.target;
      if (!target.toLowerCase().endsWith('.ipynb')) {
        return { ok: false, content: 'Path must end with .ipynb' };
      }
      const raw = await readFile(target, 'utf8');
      const nb = JSON.parse(raw) as { cells?: NotebookCell[] };
      const selected = selectEditableNotebookCell(nb.cells, args.cell_index);
      if (!selected.ok) return selected;
      selected.cell.source = formatNotebookSource(args.source);
      await writeFile(target, `${JSON.stringify(nb, null, 2)}\n`, 'utf8');
      await persistCloudFolderAfterWrite(context, target);
      return { ok: true, content: `Updated cell ${args.cell_index} in ${args.path}` };
    }
  };

  const a2uiRenderTool: ToolContract<{
    surfaceId: string;
    catalogId?: string;
    messages: A2uiMessage[];
  }> = {
    name: 'a2ui_render',
    description:
      'Render or update an Agent-to-UI (A2UI v0.9) surface in the chat. Pass a sequence of envelope messages (createSurface / updateComponents / updateDataModel / deleteSurface). Use catalogId "https://ppeng.dev/agent-core/a2ui/v1" for project-native components (TaskCard, ApprovalRequest, …) or the basic catalog for generic UI. The surface is persisted with the assistant turn so it re-renders on session reload. Load the "a2ui" skill for the catalog cheat-sheet.',
    inputSchema: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string', description: 'Stable id for this surface (reuse to update an existing surface)' },
        catalogId: {
          type: 'string',
          description: `Defaults to ${AGENT_NATIVE_CATALOG_ID}. Use ${BASIC_CATALOG_ID} for generic basic-catalog components.`
        },
        messages: {
          type: 'array',
          description: 'A2UI v0.9 envelope sequence. First call to a new surfaceId must include a createSurface message.'
        }
      },
      required: ['surfaceId', 'messages']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(_context, args) {
      const surfaceId = String(args.surfaceId ?? '').trim();
      if (!surfaceId) return { ok: false, content: 'surfaceId is required' };
      const incoming = Array.isArray(args.messages) ? args.messages : [];
      if (incoming.length === 0) {
        return { ok: false, content: 'messages must be a non-empty array of A2UI envelopes' };
      }

      const fallbackCatalogId =
        typeof args.catalogId === 'string' && args.catalogId.trim()
          ? args.catalogId.trim()
          : AGENT_NATIVE_CATALOG_ID;

      // Auto-stamp version + surfaceId so agents can omit obvious boilerplate.
      const messages: A2uiMessage[] = incoming.map((raw, idx) => {
        const source =
          raw && typeof raw === 'object' ? (raw as unknown as Record<string, unknown>) : {};
        const m: Record<string, unknown> = { ...source };
        if (m.version === undefined) m.version = A2UI_PROTOCOL_VERSION;
        if (m.createSurface && typeof m.createSurface === 'object') {
          const cs = m.createSurface as Record<string, unknown>;
          if (!cs.surfaceId) cs.surfaceId = surfaceId;
          if (!cs.catalogId) cs.catalogId = fallbackCatalogId;
        }
        if (m.updateComponents && typeof m.updateComponents === 'object') {
          const uc = m.updateComponents as Record<string, unknown>;
          if (!uc.surfaceId) uc.surfaceId = surfaceId;
        }
        if (m.updateDataModel && typeof m.updateDataModel === 'object') {
          const ud = m.updateDataModel as Record<string, unknown>;
          if (!ud.surfaceId) ud.surfaceId = surfaceId;
        }
        if (m.deleteSurface && typeof m.deleteSurface === 'object') {
          const ds = m.deleteSurface as Record<string, unknown>;
          if (!ds.surfaceId) ds.surfaceId = surfaceId;
        }
        const candidate = m as unknown as A2uiMessage;
        const sid = surfaceIdOf(candidate);
        if (sid && sid !== surfaceId) {
          throw new Error(`messages[${idx}] surfaceId ${sid} does not match tool arg ${surfaceId}`);
        }
        return candidate;
      });

      let result;
      try {
        result = validateA2uiStream(messages);
      } catch (error) {
        return { ok: false, content: error instanceof Error ? error.message : String(error) };
      }

      // A batch that includes createSurface stamps the actual catalogId on the
      // SurfaceUpdatePart; otherwise we leave it empty (the renderer derives
      // the live catalogId from the cross-message accumulator anyway). The
      // caller-supplied `args.catalogId` is only used as the createSurface
      // default, not as a per-part claim.
      const surface = result.surfaces.get(surfaceId);
      const batchHasCreate = messages.some(
        (m) => m && typeof m === 'object' && 'createSurface' in (m as unknown as Record<string, unknown>)
      );
      const catalogId = batchHasCreate ? (surface?.catalogId || fallbackCatalogId) : '';
      const summary =
        `Surface ${surfaceId} updated with ${messages.length} message(s).` +
        (result.warnings.length ? `\nWarnings:\n - ${result.warnings.join('\n - ')}` : '');
      return {
        ok: true,
        content: summary,
        metadata: {
          a2uiMessages: messages,
          a2uiSurfaceId: surfaceId,
          a2uiCatalogId: catalogId
        }
      };
    }
  };

  const a2uiDeleteSurfaceTool: ToolContract<{ surfaceId: string }> = {
    name: 'a2ui_delete_surface',
    description: 'Dismiss a previously rendered A2UI surface by id.',
    inputSchema: {
      type: 'object',
      properties: {
        surfaceId: { type: 'string' }
      },
      required: ['surfaceId']
    },
    approvalMode: 'never',
    sideEffectLevel: 'none',
    async execute(_context, args) {
      const surfaceId = String(args.surfaceId ?? '').trim();
      if (!surfaceId) return { ok: false, content: 'surfaceId is required' };
      const messages: A2uiMessage[] = [
        { version: A2UI_PROTOCOL_VERSION, deleteSurface: { surfaceId } }
      ];
      return {
        ok: true,
        content: `Surface ${surfaceId} dismissed.`,
        metadata: {
          a2uiMessages: messages,
          a2uiSurfaceId: surfaceId,
          // Catalog id is unknown post-delete; renderer doesn't need it for delete.
          a2uiCatalogId: ''
        }
      };
    }
  };

  const tools: ToolContract<any>[] = [
    bashTool,
    ...registeredMachineTools,
    ...agentInboxTools,
    workEvidenceTool,
    readFileTool,
    visionAnalyzeTool,
    grepFilesTool,
    globFilesTool,
    webFetchTool,
    webSearchTool,
    spillToolResultTool,
    retrieveToolResultTool,
    ...memoryTools,
    ...createHistoryTools(services),
    ...createPlanTools(),
    ...createInteractionTools(),
    ...(services.stateStore
      ? [
          createSecureFormTool({
            port: secureFormPortFor(services.stateStore),
            readMeta: (sessionId) => {
              const session = services.stateStore?.getSession(sessionId);
              const meta = session?.metadata?.[SECURE_FORM_META];
              return meta && typeof meta === 'object' ? (meta as { id?: string }) : undefined;
            },
            writeMeta: (sessionId, patch) => {
              const session = services.stateStore?.getSession(sessionId);
              if (!session || !services.stateStore) return;
              services.stateStore.updateSession(sessionId, {
                metadata: { ...session.metadata, [SECURE_FORM_META]: patch }
              });
            },
            getVault: () => getBoundUserVault()
          })
        ]
      : []),
    createRoomRouteTool(),
    writeFileTool,
    editFileTool,
    todoWriteTool,
    searchSkillsTool,
    loadSkillTool,
    taskCreateTool,
    taskGetTool,
    taskUpdateTool,
    taskListTool,
    harnessWriteSpecTool,
    spawnSubagentTool,
    spawnTeammateTool,
    listTeamTool,
    sendMessageTool,
    readInboxTool,
    bgRunTool,
    bgCheckTool,
    workspaceListTool,
    recordSummaryTool,
    lspRequestTool,
    ...(services.chatAttachmentStore
      ? [chatAttachmentTool(services.chatAttachmentStore), searchChatAttachmentTool(services.chatAttachmentStore)]
      : []),
    ...createArtifactTools()
  ];

  if (services.compactContext) {
    tools.push(createCompactContextTool({ compactContext: services.compactContext }));
  }

  if (notebookToolsEnabled()) {
    tools.push(notebookEditTool);
  }

  if (options.includeDormantCapabilities || a2uiToolsEnabled()) tools.push(a2uiRenderTool, a2uiDeleteSurfaceTool);

  if (externalAiToolsEnabled()) {
    tools.push(...createExternalAiTools({ settingsStore: services.stateStore }));
  }

  return stampBuiltinAccess(tools);
}

function countNonOverlapping(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

const BUILTIN_ACCESS: Record<string, NonNullable<ToolContract['access']>> = {
  read_file: 'read', grep_files: 'read', glob_files: 'read', spill_tool_result: 'read', retrieve_tool_result: 'read',
  search_skills: 'read', load_skill: 'read', task_get: 'read', task_list: 'read', list_team: 'read', read_inbox: 'read',
  bg_check: 'read', workspace_list: 'read', lsp_request: 'read', list_machines: 'read', list_email_inboxes: 'read',
  check_email_inbox_availability: 'read', search_email_threads: 'read', read_email_thread: 'read',
  memory_get: 'read', memory_search: 'read', memory_read: 'read', memory_prefetch: 'read',
  history_search: 'read', history_read: 'read', read_chat_attachment: 'read', search_chat_attachment: 'read', read_artifact_page: 'read', search_artifact_content: 'read',
  write_file: 'edit', edit_file: 'edit', notebook_edit: 'edit', harness_write_spec: 'edit', TodoWrite: 'edit',
  task_create: 'edit', task_update: 'edit', record_summary: 'edit', memory_set: 'edit', memory_delete: 'edit',
  handoff_state: 'edit', submit_plan: 'edit', request_confirmation: 'edit', confirm_plan: 'edit', start_step: 'edit',
  complete_step: 'edit', fail_step: 'edit', ask_user: 'edit', save_user_info: 'edit', collect_credentials: 'edit',
  secure_form: 'edit', register_machine: 'edit', unregister_machine: 'edit', copy_to_machine: 'edit',
  copy_from_machine: 'edit', claim_email_inbox: 'edit', room_route_turn: 'delegate', compact_context: 'edit',
  bash: 'bash', bg_run: 'bash', work_evidence: 'bash',
  web_fetch: 'network', web_search: 'network', vision_analyze: 'network',
  send_message: 'network',
  spawn_subagent: 'delegate', spawn_teammate: 'delegate', a2ui_render: 'delegate', a2ui_delete_surface: 'delegate',
  claude_code: 'delegate', codex_exec: 'delegate', cursor_agent: 'delegate'
};

function inferBuiltinAccess(name: string): NonNullable<ToolContract['access']> {
  const known = BUILTIN_ACCESS[name];
  if (known) return known;
  if (/^(spawn_|a2ui_|claude_|codex_|cursor_|room_route_)/.test(name)) return 'delegate';
  if (/^(web_|vision_|browser_|schedule_social_|send_message|tailscale_)/.test(name)) return 'network';
  if (name === 'bash' || name === 'bg_run' || name === 'work_evidence') return 'bash';
  if (/^(read_|grep_|glob_|spill_|retrieve_|search_|load_skill|task_get|task_list|list_|memory_get|memory_search|memory_read|memory_prefetch|history_|bg_check|workspace_list|lsp_|get_|vault_list|vault_get)/.test(name)) return 'read';
  return 'edit';
}

/** Builtins always carry a class. `other` is reserved for unknown external tools. */
function stampBuiltinAccess(tools: ToolContract<any>[]): ToolContract<any>[] {
  return tools.map((tool) => (tool.access ? tool : { ...tool, access: inferBuiltinAccess(tool.name) }));
}

export { createExternalAiTools };
