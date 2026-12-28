import { spawn } from 'node:child_process';
import { sanitizeSpawnEnv, type ToolContract } from '@ppeng/agent-core';
import { truncate } from '../util.js';

type K8sArgs = {
  /** kubectl verb — restricted to read-only verbs. */
  verb?: 'get' | 'describe' | 'logs' | 'top';
  /** Resource name e.g. pods, deploy, svc. */
  resource: string;
  namespace?: string;
  /** Optional object name. Use `resource: 'deploy/api'` for the TYPE/NAME form. */
  name?: string;
  /** Output format for `get`/`describe`. Default: yaml for describe, json for get. */
  output?: 'json' | 'yaml' | 'wide';
  /** Extra flags as plain tokens (validated against an allow-list below). */
  flags?: string[];
};

const ALLOWED_VERBS = new Set(['get', 'describe', 'logs', 'top']);
const ALLOWED_OUTPUTS = new Set(['json', 'yaml', 'wide']);
// Conservative allow-list: read-only flags only, mapped to whether they take a value.
const ALLOWED_FLAGS = new Map([
  ['--all-namespaces', false], ['-A', false],
  ['--show-labels', false],
  ['--no-headers', false],
  ['--selector', true], ['-l', true],
  ['--field-selector', true],
  ['--container', true], ['-c', true],
  ['--tail', true],
  ['--since', true],
  ['--previous', false],
  ['--sort-by', true],
  ['--output-watch-events', false],
]);

// Neither pattern admits a leading "-", so a positional can never become a flag.
/** Object or namespace name; ":" covers RBAC names such as system:node. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9._:-]*$/i;
/** TYPE[.VERSION][.GROUP] or TYPE/NAME, comma-separated. */
const RESOURCE_PATTERN = /^[a-z0-9][a-z0-9.-]*(\/[a-z0-9][a-z0-9._:-]*)?(,[a-z0-9][a-z0-9.-]*(\/[a-z0-9][a-z0-9._:-]*)?)*$/i;
/** The Secret type in any spelling kubectl resolves: secret, Secrets, secrets.v1, secret/db. */
const SECRET_PATTERN = /(^|,)secrets?([./,]|$)/i;

function validateFlags(flags: string[]): string | undefined {
  for (let i = 0; i < flags.length; i++) {
    const flag = String(flags[i]);
    // A bare token here would be another positional, e.g. "secret/db" after "pod/a".
    if (!flag.startsWith('-')) return `unexpected argument ${flag}: flags may only contain flags and their values`;
    const bare = flag.split('=')[0]!;
    const takesValue = ALLOWED_FLAGS.get(bare);
    if (takesValue === undefined) return `flag ${bare} is not on the read-only allow-list`;
    if (!takesValue || flag.includes('=')) continue;
    const value = flags[++i];
    if (value === undefined || String(value).startsWith('-')) {
      return `flag ${bare} needs a value (use ${bare}=VALUE if it starts with "-")`;
    }
  }
  return undefined;
}

function validateTarget({ resource, name, namespace }: K8sArgs): string | undefined {
  if (typeof resource !== 'string' || !RESOURCE_PATTERN.test(resource)) {
    return `${JSON.stringify(resource)} is not a valid resource`;
  }
  if (SECRET_PATTERN.test(resource)) {
    return 'reading Secrets is not allowed: their values would enter the conversation';
  }
  for (const [label, value] of Object.entries({ name, namespace })) {
    if (value && (typeof value !== 'string' || !NAME_PATTERN.test(value))) {
      return `${JSON.stringify(value)} is not a valid ${label}`;
    }
  }
  return undefined;
}

function validateArgs(args: K8sArgs): string | undefined {
  // Not in the schema, but refuse it loudly rather than silently query another cluster.
  // A kubeconfig can name an exec credential plugin, i.e. run any local command.
  if ((args as { kubeconfig?: unknown }).kubeconfig) {
    return 'kubeconfig cannot be passed as an argument; it is set through SRE_KUBECONFIG';
  }
  if (args.output && !ALLOWED_OUTPUTS.has(args.output)) {
    return `output ${args.output} is not allowed (json, yaml or wide only)`;
  }
  return validateTarget(args) ?? validateFlags(args.flags ?? []);
}

export const k8sGetTool: ToolContract<K8sArgs> = {
  name: 'k8s_get',
  description:
    'Read-only kubectl wrapper (verbs: get / describe / logs / top). Secrets are blocked. Requires kubectl on PATH and SRE_KUBECONFIG (or the standard KUBECONFIG) pointing at the right cluster.',
  inputSchema: {
    type: 'object',
    properties: {
      verb: { type: 'string', enum: ['get', 'describe', 'logs', 'top'] },
      resource: { type: 'string', description: 'pods | deploy | svc | nodes | events | …' },
      namespace: { type: 'string' },
      name: { type: 'string' },
      output: { type: 'string', enum: ['json', 'yaml', 'wide'] },
      flags: { type: 'array', items: { type: 'string' } },
    },
    required: ['resource'],
  },
  approvalMode: 'never',
  sideEffectLevel: 'system',
  ptc: { kind: 'read' },
  async execute(_context, args) {
    const verb = args.verb ?? 'get';
    if (!ALLOWED_VERBS.has(verb)) {
      return { ok: false, content: `verb ${verb} is not allowed (read-only verbs only)` };
    }
    const invalid = validateArgs(args);
    if (invalid) return { ok: false, content: invalid };

    const cmd = ['kubectl', verb, args.resource];
    if (args.name) cmd.push(args.name);
    if (args.namespace) cmd.push('-n', args.namespace);
    const defaultOut = verb === 'get' ? 'json' : undefined;
    const output = args.output || defaultOut;
    if (output && (verb === 'get' || verb === 'describe')) {
      cmd.push('-o', output);
    }
    if (args.flags && args.flags.length > 0) cmd.push(...args.flags);

    const env = sanitizeSpawnEnv();
    const kubeconfig = process.env.SRE_KUBECONFIG ?? process.env.KUBECONFIG;
    if (kubeconfig) env.KUBECONFIG = kubeconfig;

    return await new Promise((resolve) => {
      const child = spawn(cmd[0]!, cmd.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (c) => { stdout += c.toString(); });
      child.stderr?.on('data', (c) => { stderr += c.toString(); });
      child.on('error', (err) => {
        resolve({
          ok: false,
          content:
            err.message.includes('ENOENT')
              ? 'kubectl not found on PATH. Install kubectl and ensure it is on the daemon PATH.'
              : err.message,
        });
      });
      child.on('close', (code) => {
        if (code !== 0) {
          resolve({
            ok: false,
            content: `kubectl exited ${code}\n${truncate([stderr, stdout].filter(Boolean).join('\n'), 8_000)}`,
          });
          return;
        }
        resolve({ ok: true, content: truncate(stdout || '(no output)') });
      });
    });
  },
};
