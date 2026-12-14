#!/usr/bin/env node
/**
 * Minimal live-model credential probe for CI.
 * GET {BASE_URL}/models (Anthropic uses RAW_AGENT_ANTHROPIC_URL).
 * Never prints API keys. Node builtins only.
 */
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const AUTH_STATUS = new Set([401, 403]);
const QUOTA_STATUS = new Set([402, 429]);
const SKIPPABLE = new Set(['auth', 'quota', 'upstream']);
const QUOTA_RE = /insufficient|balance|quota|rate[\s_-]*limit/i;
const AUTH_RE = /invalid[\s_-]*key|unauthorized|unauthorised/i;
const MISSING_CRED_RE = /missing\s+\S*(api[_-]?key|base_url|anthropic_url|url)/i;
const TIMEOUT_RE = /timeout|etimedout|aborterror|aborted|timed out/i;
const NETWORK_RE = /econnrefused|enotfound|eai_again|fetch failed|network|socket hang up/i;
const HTTP_STATUS_RE = /\b(?:http|status(?:code)?)\s*[:=]?\s*(\d{3})\b/i;

function asObject(value) {
  return value && typeof value === 'object' ? value : null;
}

function numericStatus(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 100 && n <= 599 ? n : 0;
}

function statusFromObject(obj) {
  if (!obj) return 0;
  return (
    numericStatus(obj.status) ||
    numericStatus(obj.statusCode) ||
    numericStatus(obj.response?.status) ||
    numericStatus(obj.response?.statusCode)
  );
}

function nestedError(value) {
  const obj = asObject(value);
  if (!obj) return null;
  return obj.error ?? obj.cause ?? obj.response?.data ?? obj.response?.error ?? null;
}

function readStatus(errOrStatus, depth = 0) {
  if (depth > 4 || errOrStatus == null) return 0;
  if (typeof errOrStatus === 'number' || typeof errOrStatus === 'string') {
    const direct = numericStatus(errOrStatus);
    if (direct) return direct;
    const match = String(errOrStatus).match(HTTP_STATUS_RE);
    return match ? numericStatus(match[1]) : 0;
  }
  const obj = asObject(errOrStatus);
  if (!obj) return 0;
  return statusFromObject(obj) || readStatus(nestedError(obj), depth + 1) || readStatus(obj.message, depth + 1);
}

function readMessage(errOrStatus, depth = 0) {
  if (depth > 4 || errOrStatus == null) return '';
  if (typeof errOrStatus === 'string' || typeof errOrStatus === 'number') return String(errOrStatus);
  if (errOrStatus instanceof Error) {
    const nested = readMessage(nestedError(errOrStatus), depth + 1);
    return [errOrStatus.message, nested].filter(Boolean).join(' ');
  }
  const obj = asObject(errOrStatus);
  if (!obj) return String(errOrStatus);
  const parts = [obj.message, obj.detail, obj.statusText, readMessage(nestedError(obj), depth + 1)];
  return parts.filter((part) => typeof part === 'string' && part).join(' ');
}

function readName(errOrStatus) {
  const obj = asObject(errOrStatus);
  if (!obj) return '';
  return String(obj.name ?? obj.code ?? nestedError(obj)?.name ?? nestedError(obj)?.code ?? '');
}

function isServerStatus(status) {
  return status >= 500 && status <= 599;
}

function isTimeoutLike(errOrStatus, message, name) {
  if (/^(AbortError|TimeoutError|ETIMEDOUT|ABORT_ERR)$/i.test(name)) return true;
  if (TIMEOUT_RE.test(message) || TIMEOUT_RE.test(name)) return true;
  const code = asObject(errOrStatus)?.code;
  return code === 'ETIMEDOUT' || code === 'ABORT_ERR';
}

export function classifyLiveModelError(errOrStatus) {
  const status = readStatus(errOrStatus);
  const message = readMessage(errOrStatus);
  const name = readName(errOrStatus);
  if (AUTH_STATUS.has(status)) return 'auth';
  if (QUOTA_STATUS.has(status)) return 'quota';
  if (isServerStatus(status)) return 'upstream';
  if (isTimeoutLike(errOrStatus, message, name)) return 'upstream';
  if (NETWORK_RE.test(message) || NETWORK_RE.test(name)) return 'upstream';
  if (QUOTA_RE.test(message)) return 'quota';
  if (AUTH_RE.test(message) || MISSING_CRED_RE.test(message)) return 'auth';
  return 'unknown';
}

export function isSkippableLiveModelFailure(kind) {
  return SKIPPABLE.has(kind);
}

export function shouldSoftSkipLiveModel(env = process.env, argv = process.argv) {
  if (String(env?.GITHUB_ACTIONS ?? '') === 'true') return true;
  return Array.isArray(argv) && argv.includes('--soft-skip-auth');
}

function secretValues(env) {
  return [
    'RAW_AGENT_API_KEY',
    'RAW_AGENT_VL_API_KEY',
    'RAW_AGENT_BASE_URL',
    'RAW_AGENT_ANTHROPIC_URL',
    'RAW_AGENT_VL_BASE_URL'
  ]
    .map((key) => String(env?.[key] ?? '').trim())
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
}

export function redactLiveModelSecrets(text, env = process.env) {
  let out = String(text ?? '');
  for (const secret of secretValues(env)) out = out.split(secret).join('[REDACTED]');
  return out;
}

function sanitizeAnnotationText(text) {
  return String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/%/g, '%25').trim();
}

export function emitLiveModelSkip({ kind, detail, env = process.env } = {}) {
  const safe = redactLiveModelSecrets(detail ?? '', env);
  const oneLine = sanitizeAnnotationText(safe);
  console.log(`::warning title=Live model credential unusable::${kind ?? 'unknown'}: ${oneLine}`);
  const summary = String(env?.GITHUB_STEP_SUMMARY ?? '').trim();
  if (!summary) return;
  appendFileSync(
    summary,
    `### Live model credential unusable\n\n- kind: ${kind ?? 'unknown'}\n- ${oneLine}\n`
  );
}

function writeUsableOutput(usable, env) {
  const file = String(env?.GITHUB_OUTPUT ?? '').trim();
  if (!file) return;
  appendFileSync(file, `usable=${usable ? 'true' : 'false'}\n`);
}

function trimEnv(env, name) {
  return String(env?.[name] ?? '').trim();
}

export function resolveLiveModelProbeTarget(env = process.env) {
  const provider = trimEnv(env, 'RAW_AGENT_MODEL_PROVIDER') || 'openai-compatible';
  const apiKey = trimEnv(env, 'RAW_AGENT_API_KEY');
  const anthropic = provider === 'anthropic-compatible';
  const baseUrl = anthropic
    ? trimEnv(env, 'RAW_AGENT_ANTHROPIC_URL') || trimEnv(env, 'RAW_AGENT_BASE_URL')
    : trimEnv(env, 'RAW_AGENT_BASE_URL');
  return { provider, apiKey, baseUrl, anthropic };
}

export function modelsProbeUrl(baseUrl) {
  const trimmed = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.endsWith('/models') ? trimmed : `${trimmed}/models`;
}

function probeHeaders(target) {
  if (target.anthropic) {
    return {
      accept: 'application/json',
      'x-api-key': target.apiKey,
      authorization: `Bearer ${target.apiKey}`,
      'anthropic-version': '2023-06-01'
    };
  }
  return {
    accept: 'application/json',
    authorization: `Bearer ${target.apiKey}`
  };
}

function missingCredentialResult(target) {
  const missing = [];
  if (!target.apiKey) missing.push('RAW_AGENT_API_KEY');
  if (!target.baseUrl) missing.push(target.anthropic ? 'RAW_AGENT_ANTHROPIC_URL' : 'RAW_AGENT_BASE_URL');
  if (!missing.length) return null;
  return {
    usable: false,
    kind: 'auth',
    detail: `missing ${missing.join(', ')}`,
    status: 0
  };
}

async function readBodySnippet(response, env) {
  try {
    const text = typeof response?.text === 'function' ? await response.text() : '';
    return redactLiveModelSecrets(String(text ?? ''), env).slice(0, 240);
  } catch {
    return '';
  }
}

function resultFromFailure(errOrStatus, env, extra = {}) {
  const kind = classifyLiveModelError(errOrStatus);
  const detail = redactLiveModelSecrets(readMessage(errOrStatus) || String(errOrStatus ?? 'probe failed'), env);
  return { usable: false, kind, detail, status: readStatus(errOrStatus), ...extra };
}

export async function probeLiveModel({ env = process.env, fetchImpl, timeoutMs = 10000 } = {}) {
  const target = resolveLiveModelProbeTarget(env);
  const missing = missingCredentialResult(target);
  if (missing) return missing;

  const endpoint = modelsProbeUrl(target.baseUrl);
  const fetchFn = fetchImpl ?? globalThis.fetch;
  try {
    const response = await fetchFn(endpoint, {
      method: 'GET',
      headers: probeHeaders(target),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    const status = numericStatus(response?.status);
    if (response?.ok || (status >= 200 && status < 300)) {
      return { usable: true, kind: 'ok', detail: 'ok', status, endpoint };
    }
    if (status >= 300 && status < 400) {
      return { usable: false, kind: 'upstream', detail: `HTTP ${status} redirect blocked`, status, endpoint };
    }
    // Some OpenAI-compatible gateways omit GET /models. Continue to the real eval.
    if (status === 404 || status === 405) {
      return { usable: true, kind: 'ok', detail: `HTTP ${status} on /models; continue`, status, endpoint };
    }
    const body = await readBodySnippet(response, env);
    const classified = resultFromFailure({ status, message: body || `HTTP ${status}` }, env, { endpoint });
    if (classified.kind === 'unknown' && status) classified.detail = `HTTP ${status}${body ? `: ${body}` : ''}`;
    return classified;
  } catch (err) {
    return resultFromFailure(err, env, { endpoint });
  }
}

function cliArgv(argv) {
  return Array.isArray(argv) ? argv : process.argv;
}

export async function runLiveModelProbeCli({
  env = process.env,
  argv = process.argv,
  fetchImpl,
  timeoutMs = 10000
} = {}) {
  const probe = await probeLiveModel({ env, fetchImpl, timeoutMs });
  writeUsableOutput(probe.usable, env);
  if (probe.usable) {
    console.log('live-model-probe: usable');
    return 0;
  }
  const soft = shouldSoftSkipLiveModel(env, cliArgv(argv));
  if (soft && isSkippableLiveModelFailure(probe.kind)) {
    emitLiveModelSkip({ kind: probe.kind, detail: probe.detail, env });
    return 0;
  }
  // Unclassified probe failures should not paint CI red before the live eval runs.
  if (soft && probe.kind === 'unknown') {
    writeUsableOutput(true, env);
    console.log(`live-model-probe: inconclusive (${redactLiveModelSecrets(probe.detail, env)}); continuing`);
    return 0;
  }
  console.error(`live-model-probe: unusable (${probe.kind}): ${redactLiveModelSecrets(probe.detail, env)}`);
  return 1;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  runLiveModelProbeCli().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(redactLiveModelSecrets(err instanceof Error ? err.message : err));
      process.exitCode = 1;
    }
  );
}
