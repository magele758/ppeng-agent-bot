import { spawn } from 'node:child_process';
import { sanitizeSpawnEnv } from '../sandbox/env-sanitizer.js';
import { terminateProcessTree, treeKillSpawnOptions } from '../sandbox/process-tree.js';
import { envInt } from '../env.js';

/** Lifecycle hook phases aligned with the Claude Code-style extension surface. */
export type LifecycleHookPhase =
  | 'session_start'
  | 'user_prompt_submit'
  | 'pre_tool_use'
  | 'post_tool_use'
  | 'pre_compact'
  | 'stop'
  | 'subagent_stop';

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface LifecycleHookPayload {
  phase: LifecycleHookPhase;
  sessionId: string;
  /** Tool name when phase is pre/post_tool_use */
  tool?: string;
  input?: unknown;
  ok?: boolean;
  content?: string;
  /** Optional free-form context (prompt text, compact reason, stop reason, …) */
  context?: Record<string, unknown>;
}

export interface ToolHookPayload {
  phase: 'pre_tool_use' | 'post_tool_use';
  tool: string;
  sessionId: string;
  input: unknown;
  ok?: boolean;
  content?: string;
}

export interface ToolHookResult {
  block?: boolean;
  message?: string;
  /** Replace tool input (pre_tool_use only) */
  input?: unknown;
}

interface HookSpecificOutput {
  updatedInput?: unknown;
  systemMessage?: string;
  /**
   * Claude-style permission decision.
   * - allow: proceed
   * - deny: block (same as block=true)
   * - ask: force human approval for this tool call
   */
  permissionDecision?: PermissionDecision;
}

export interface LifecycleHookResult extends ToolHookResult, HookSpecificOutput {
  hookSpecificOutput?: HookSpecificOutput;
}

const PHASE_ENV: Record<LifecycleHookPhase, string> = {
  session_start: 'RAW_AGENT_HOOK_SESSION_START',
  user_prompt_submit: 'RAW_AGENT_HOOK_USER_PROMPT_SUBMIT',
  pre_tool_use: 'RAW_AGENT_HOOK_PRE_TOOL',
  post_tool_use: 'RAW_AGENT_HOOK_POST_TOOL',
  pre_compact: 'RAW_AGENT_HOOK_PRE_COMPACT',
  stop: 'RAW_AGENT_HOOK_STOP',
  subagent_stop: 'RAW_AGENT_HOOK_SUBAGENT_STOP'
};

const FAIL_CLOSED_PHASES = new Set<LifecycleHookPhase>(['pre_tool_use', 'user_prompt_submit', 'pre_compact']);

function isToolPhase(phase: LifecycleHookPhase): phase is ToolHookPayload['phase'] {
  return phase === 'pre_tool_use' || phase === 'post_tool_use';
}

function parseHookOutput(stdout: string, toolPhase: boolean): LifecycleHookResult {
  const message = stdout.trim();
  if (!message) return {};
  try {
    const result: unknown = JSON.parse(message);
    if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
      return result as LifecycleHookResult;
    }
  } catch {
    // Hooks may also emit plain text.
  }
  return toolPhase ? { message } : { message, systemMessage: message };
}

function flattenHookOutput(result: LifecycleHookResult): LifecycleHookResult {
  const nested = result.hookSpecificOutput;
  if (!nested) return result;
  return {
    ...result,
    permissionDecision: result.permissionDecision ?? nested.permissionDecision,
    updatedInput: result.updatedInput ?? nested.updatedInput,
    systemMessage: result.systemMessage ?? nested.systemMessage
  };
}

function normalizeInput(result: LifecycleHookResult, toolPhase: boolean): LifecycleHookResult {
  if (result.updatedInput !== undefined && result.input === undefined) {
    return { ...result, input: result.updatedInput };
  }
  if (toolPhase && result.input !== undefined && result.updatedInput === undefined) {
    return { ...result, updatedInput: result.input };
  }
  return result;
}

function normalizeDecision(result: LifecycleHookResult): LifecycleHookResult {
  if (result.permissionDecision === 'deny') {
    return { ...result, block: true };
  }
  if (result.permissionDecision === 'allow' && result.block === undefined) {
    return { ...result, block: false };
  }
  return result;
}

async function runScriptHook(
  env: NodeJS.ProcessEnv,
  payload: LifecycleHookPayload
): Promise<LifecycleHookResult> {
  const scriptPath = env[PHASE_ENV[payload.phase]]?.trim();
  if (!scriptPath) {
    return {};
  }

  const toolPhase = isToolPhase(payload.phase);
  const failClosed = FAIL_CLOSED_PHASES.has(payload.phase);
  const body = `${JSON.stringify(payload)}\n`;
  const useNode = /\.(?:[cm]?js|ts)$/.test(scriptPath);
  const command = useNode ? process.execPath : scriptPath;
  const args = useNode ? [scriptPath] : [];

  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: sanitizeSpawnEnv({ overrides: env }),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      ...treeKillSpawnOptions()
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      terminateProcessTree(child);
    }, envInt(env, 'RAW_AGENT_HOOK_TIMEOUT_MS', 30_000));

    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      out += data;
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      err += data;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({
        block: failClosed && !toolPhase,
        message: `hook spawn error: ${e instanceof Error ? e.message : String(e)}`
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const killed = signal != null;
      const badExit = code !== 0 && code !== null;
      if (killed || badExit) {
        const detail = killed ? `signal ${signal}` : `exit ${code}`;
        resolve({
          block: failClosed,
          message: err || out || `hook ${detail}`
        });
        return;
      }
      resolve(parseHookOutput(out, toolPhase));
    });
    // The child's error/exit result also covers early exits that close stdin.
    child.stdin.on('error', () => {});
    child.stdin.end(body);
  });
}

/** Compatibility entry point for callers that use the raw tool hook result. */
export function runToolHook(env: NodeJS.ProcessEnv, payload: ToolHookPayload): Promise<ToolHookResult> {
  return runScriptHook(env, payload);
}

/** Run a lifecycle hook and normalize Claude-style output for runtime consumers. */
export async function runLifecycleHook(
  env: NodeJS.ProcessEnv,
  payload: LifecycleHookPayload
): Promise<LifecycleHookResult> {
  const { phase, tool, sessionId, input, ok, content } = payload;
  const toolPhase = isToolPhase(phase);
  const scriptPayload = toolPhase ? { phase, tool: tool ?? 'unknown', sessionId, input, ok, content } : payload;
  const result = await runScriptHook(env, scriptPayload);
  return normalizeDecision(normalizeInput(flattenHookOutput(result), toolPhase));
}

/** Map lifecycle result to approval / block decisions for the tool gate. */
export function lifecycleForcesApproval(result: LifecycleHookResult): boolean {
  return result.permissionDecision === 'ask';
}

export function lifecycleBlocks(result: LifecycleHookResult): boolean {
  return result.block === true || result.permissionDecision === 'deny';
}
