import { createLogger } from '../logger.js';
import type { AgentSandbox, AgentSandboxExecRequest, AgentSandboxExecResult } from './agent-sandbox-types.js';
import { commandHardlineSandboxResult } from './command-hardline.js';
import { explicitNetworkAllowed } from './os-sandbox.js';

const log = createLogger('sandbox-microservice');

/**
 * Microservice-level runner: agent-core treats execution as RPC to a pool
 * (K8s Job worker, dedicated daemon, internal gateway).
 *
 * Suggested env:
 * - `RAW_AGENT_SANDBOX_RUNNER_URL` — e.g. https://agent-runner.internal/v1
 *
 * Suggested contract: `POST /run` with same JSON as remote_vm; response ditto.
 * You may later split: allocate sandbox → run → release, for long-lived runners.
 */
function createExecutionAbort(req: AgentSandboxExecRequest): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = req.timeoutMs && req.timeoutMs > 0 ? setTimeout(() => controller.abort(), req.timeoutMs) : undefined;
  const onAbort = () => controller.abort();
  if (req.signal?.aborted) {
    controller.abort();
  } else if (req.signal) {
    req.signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
  };
}

function parseRunnerJson(raw: string): { stdout?: unknown; stderr?: unknown; code?: unknown } {
  try {
    return (JSON.parse(raw) as { stdout?: unknown; stderr?: unknown; code?: unknown } | null) ?? {};
  } catch {
    return {};
  }
}

function toMicroserviceResult(resOk: boolean, status: number, raw: string): AgentSandboxExecResult {
  if (!resOk) {
    return {
      stdout: '',
      stderr: raw.slice(0, 8000) || `HTTP ${status}`,
      code: 1,
      signal: null,
      kind: 'microservice',
      backend: 'runner-http'
    };
  }
  const parsed = parseRunnerJson(raw);
  const hasCode = typeof parsed.code === 'number' && Number.isFinite(parsed.code);
  const stderr = String(parsed.stderr ?? '');
  return {
    stdout: String(parsed.stdout ?? ''),
    stderr: hasCode
      ? stderr
      : [stderr, '[sandbox:microservice] missing numeric exit code in runner response'].filter(Boolean).join('\n'),
    code: hasCode ? (parsed.code as number) : 1,
    signal: null,
    kind: 'microservice',
    backend: 'runner-http'
  };
}

export class MicroserviceAgentSandbox implements AgentSandbox {
  readonly kind = 'microservice' as const;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}

  async execute(req: AgentSandboxExecRequest): Promise<AgentSandboxExecResult> {
    const denied = commandHardlineSandboxResult(req.command, 'microservice');
    if (denied) return denied;
    const base = (this.env.RAW_AGENT_SANDBOX_RUNNER_URL ?? '').trim().replace(/\/$/, '');
    if (!base) {
      log.warn('RAW_AGENT_SANDBOX_RUNNER_URL unset; microservice sandbox returns synthetic failure');
      return {
        stdout: '',
        stderr:
          '[sandbox:microservice] RAW_AGENT_SANDBOX_RUNNER_URL is not configured. ' +
          'Deploy a runner service and set this to its base URL.',
        code: 127,
        signal: null,
        kind: 'microservice',
        backend: 'microservice-unconfigured'
      };
    }

    const { signal, cleanup } = createExecutionAbort(req);
    try {
      const res = await fetch(`${base}/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: req.command,
          cwd: req.cwd,
          workspace: req.workspace,
          timeoutMs: req.timeoutMs,
          allowNetwork: explicitNetworkAllowed(req.allowNetwork),
          sessionId: req.sessionId
        }),
        signal
      });
      return toMicroserviceResult(res.ok, res.status, await res.text());
    } catch (e) {
      return {
        stdout: '',
        stderr: `[sandbox:microservice] ${e instanceof Error ? e.message : String(e)}`,
        code: 1,
        signal: null,
        kind: 'microservice',
        backend: 'runner-http'
      };
    } finally {
      cleanup();
    }
  }
}
