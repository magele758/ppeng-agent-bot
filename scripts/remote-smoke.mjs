#!/usr/bin/env node
/**
 * 可选「真模型」冒烟：需配置 OpenAI 兼容或 Anthropic 兼容环境变量。
 * CI 中仅在配置了对应 Secrets 时运行。
 * Skippable credential failures emit ::warning title=Live model credential unusable::
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RawAgentRuntime } from '../packages/core/dist/runtime.js';
import {
  formatRemoteEnvInspection,
  inspectRemoteEnv
} from '../packages/core/dist/model/remote-env.js';
import {
  classifyLiveModelError,
  emitLiveModelSkip,
  isSkippableLiveModelFailure,
  probeLiveModel,
  redactLiveModelSecrets,
  shouldSoftSkipLiveModel
} from './ci/live-model-probe.mjs';

/** 未设置时跳过（避免本地误跑）；CI 里会显式设为 openai-compatible / anthropic-compatible */
const provider = process.env.RAW_AGENT_MODEL_PROVIDER ?? 'heuristic';
const argv = process.argv;

function requiredEnvNames() {
  if (provider === 'anthropic-compatible') {
    return ['RAW_AGENT_API_KEY', 'RAW_AGENT_MODEL_NAME', 'RAW_AGENT_ANTHROPIC_URL'];
  }
  return ['RAW_AGENT_API_KEY', 'RAW_AGENT_MODEL_NAME', 'RAW_AGENT_BASE_URL'];
}

function missingRequiredEnv() {
  return requiredEnvNames().filter((name) => !process.env[name]?.trim());
}

function requireEnv(name) {
  const v = process.env[name]?.trim();
  if (!v) {
    throw new Error(`Missing ${name} for remote smoke (${provider})`);
  }
  return v;
}

function softSkipEnabled() {
  return shouldSoftSkipLiveModel(process.env, argv);
}

function skipLiveModel(kind, detail) {
  emitLiveModelSkip({ kind, detail, env: process.env });
  process.exit(0);
}

function maybeSoftSkipError(err) {
  const kind = classifyLiveModelError(err);
  if (softSkipEnabled() && isSkippableLiveModelFailure(kind)) {
    skipLiveModel(kind, err instanceof Error ? err.message : String(err));
  }
}

async function probeOrSkip() {
  const probe = await probeLiveModel({ env: process.env });
  if (probe.usable) return;
  if (softSkipEnabled() && isSkippableLiveModelFailure(probe.kind)) {
    skipLiveModel(probe.kind, probe.detail);
  }
}

async function main() {
  if (provider === 'heuristic') {
    console.log('remote-smoke: skip (RAW_AGENT_MODEL_PROVIDER=heuristic)');
    return;
  }

  if (!process.env.RAW_AGENT_USE_JSON_MODE?.trim()) {
    process.env.RAW_AGENT_USE_JSON_MODE = '0';
  }

  const missing = missingRequiredEnv();
  if (missing.length) {
    if (softSkipEnabled()) skipLiveModel('auth', `missing ${missing.join(', ')}`);
    for (const name of missing) requireEnv(name);
  }

  console.log('remote-smoke: env', formatRemoteEnvInspection(inspectRemoteEnv(process.env)));
  await probeOrSkip();

  const repoRoot = mkdtempSync(join(tmpdir(), 'ppeng-remote-repo-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'ppeng-remote-state-'));

  const runtime = new RawAgentRuntime({ repoRoot, stateDir });
  const session = runtime.createChatSession({
    title: 'CI remote smoke',
    message: 'Reply with exactly the two letters OK and nothing else.'
  });

  await runtime.runSession(session.id);
  const text = runtime.getLatestAssistantText(session.id) ?? '';

  if (!text.includes('OK')) {
    console.error('remote-smoke: expected assistant to contain OK, got:', text.slice(0, 500));
    process.exit(1);
  }

  console.log('remote-smoke: OK (adapter:', runtime.modelAdapter.name + ')');
}

main().catch((e) => {
  maybeSoftSkipError(e);
  console.error(redactLiveModelSecrets(e instanceof Error ? e.stack ?? e.message : e));
  process.exit(1);
});
