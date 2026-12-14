#!/usr/bin/env node
/**
 * Live-model compact A/B: keep_recent vs after_text_assistant (same seeded
 * ls / git status / test-stack stdout). CI runs this only when repository
 * secrets include RAW_AGENT_API_KEY.
 *
 * Policy is written to daemon_control KV (same path as Lab). No new RAW_AGENT_*
 * feature switch. Does not print API keys or env dumps.
 * Skippable credential failures emit ::warning title=Live model credential unusable::
 *
 * COMPACT_AB_POLICIES=keep_recent,after_text_assistant
 * COMPACT_AB_CASES=silent
 * COMPACT_AB_OUT_DIR=/path  (writes compact-ab-report.json + .txt)
 */
import { compactRecallPassed } from './agent-eval/context-reliability.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RawAgentRuntime } from '../packages/core/dist/runtime.js';
import {
  formatRemoteEnvInspection,
  inspectRemoteEnv
} from '../packages/core/dist/model/remote-env.js';
import {
  resolveMicroCompactConfig,
  writeCompactSettings
} from '../packages/core/dist/session/compact-settings.js';
import { microCompactMessages } from '../packages/core/dist/session/micro-compact.js';
import {
  applyCompactAbSeedToStore,
  buildCompactAbSeed,
  followUpToolCalls,
  formatCompactAbReport,
  parseCaseList,
  parsePolicyList,
  previewCompactAbView,
  redactAnswerPreview,
  scoreRecall,
  seedToolName,
  summarizeCompactAbRuns,
  summarizeSeedTools
} from '../packages/core/dist/session/compact-ab-harness.js';
import {
  classifyLiveModelError,
  emitLiveModelSkip,
  isSkippableLiveModelFailure,
  probeLiveModel,
  redactLiveModelSecrets,
  shouldSoftSkipLiveModel
} from './ci/live-model-probe.mjs';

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
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing ${name} for compact-ab (${provider})`);
  }
  return value;
}

function softSkipEnabled() {
  return shouldSoftSkipLiveModel(process.env, argv);
}

function dropTrailingAssistant(messages) {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  return last?.role === 'assistant' ? messages.slice(0, -1) : messages;
}

function usageFromSession(session) {
  const totals = session?.metadata?.usageTotals;
  if (!totals || typeof totals !== 'object') return undefined;
  return {
    inputTokens: Number(totals.inputTokens) || 0,
    outputTokens: Number(totals.outputTokens) || 0,
    totalTokens: Number(totals.totalTokens) || 0,
    requests: Number(totals.requests) || 0
  };
}

function skippableKindFromRow(row) {
  if (!row?.error) return null;
  const kind = classifyLiveModelError(row.error);
  return isSkippableLiveModelFailure(kind) ? kind : null;
}

function isSemanticRecallFailure(row) {
  if (skippableKindFromRow(row)) return false;
  return row?.recalled !== true || Boolean(row?.error);
}

function skippableOnlyFailure(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return false;
  let sawSkip = false;
  for (const row of runs) {
    if (isSemanticRecallFailure(row)) return false;
    if (skippableKindFromRow(row)) sawSkip = true;
  }
  return sawSkip;
}

async function runOne(runtime, policy, caseId) {
  const seed = buildCompactAbSeed({ caseId });
  writeCompactSettings(runtime.store, {
    policy,
    keepRecent: policy === 'keep_recent' ? 3 : 0
  });
  const preview = previewCompactAbView(policy, seed);
  const started = Date.now();
  const session = runtime.createChatSession({
    title: `compact-ab ${policy} ${caseId}`,
    agentId: 'general',
    message: seed.firstUser
  });
  applyCompactAbSeedToStore(runtime.store, session.id, seed);
  runtime.sendUserMessage(session.id, seed.followUp);

  const row = {
    policy,
    caseId,
    token: seed.token,
    recalled: false,
    expectedTokenInView: preview.tokenInView,
    collapsed: preview.collapsed,
    charsSaved: preview.charsSaved,
    viewTokens: preview.tokens,
    baselineTokens: preview.baselineTokens,
    elapsedMs: 0,
    answerPreview: '',
    toolName: seedToolName(seed),
    stdoutSummary: summarizeSeedTools(seed)
  };

  try {
    await runtime.runSession(session.id);
  } catch (err) {
    row.error = redactLiveModelSecrets(err instanceof Error ? err.message : String(err));
    row.elapsedMs = Date.now() - started;
    return row;
  }

  const rec = runtime.store.getSession(session.id);
  const answer = runtime.getLatestAssistantText(session.id) ?? '';
  const folded = runtime.store.foldMessages(session.id);
  const live = microCompactMessages(
    dropTrailingAssistant(folded),
    resolveMicroCompactConfig({ store: runtime.store, env: process.env })
  );

  row.collapsed = live.stats.collapsed;
  row.charsSaved = live.stats.charsSaved;
  row.followUpTools = followUpToolCalls(runtime.store.foldMessages(session.id), seed.followUp);
  row.recalled = scoreRecall({ answer, token: seed.token, followUpTools: row.followUpTools });
  row.answerPreview = redactAnswerPreview(answer);
  row.usage = usageFromSession(rec);
  if (typeof rec?.metadata?.usageCostUsd === 'number') {
    row.costUsd = rec.metadata.usageCostUsd;
  }
  row.sessionStatus = rec?.status;
  row.elapsedMs = Date.now() - started;

  if (rec?.status === 'waiting_approval') {
    row.error = 'session waiting_approval';
  } else if (!answer.trim()) {
    row.error = 'empty assistant reply';
  }

  return row;
}

async function writeReport(report) {
  const outDir = process.env.COMPACT_AB_OUT_DIR?.trim();
  if (!outDir) return;
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'compact-ab-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(join(outDir, 'compact-ab-report.txt'), `${formatCompactAbReport(report)}\n`);
}

async function writeSkippedReport(skipReason) {
  const safeReason = redactLiveModelSecrets(skipReason ?? '', process.env);
  const report = {
    generatedAt: new Date().toISOString(),
    skipped: true,
    skipReason: safeReason,
    runs: [],
    summary: summarizeCompactAbRuns([])
  };
  console.log(formatCompactAbReport(report));
  await writeReport(report);
  return report;
}

async function skipUnusableCredentials(kind, detail) {
  await writeSkippedReport(`live model ${kind}: ${detail}`);
  emitLiveModelSkip({ kind, detail, env: process.env });
  process.exit(0);
}

async function probeOrSkipCredentials() {
  const missing = missingRequiredEnv();
  if (missing.length) {
    if (softSkipEnabled()) await skipUnusableCredentials('auth', `missing ${missing.join(', ')}`);
    for (const name of missing) requireEnv(name);
  }
  const probe = await probeLiveModel({ env: process.env });
  if (probe.usable) return;
  if (softSkipEnabled() && isSkippableLiveModelFailure(probe.kind)) {
    await skipUnusableCredentials(probe.kind, probe.detail);
  }
}

async function runPolicyCaseLoop(runtime, policies, cases) {
  const runs = [];
  // Short-circuit remaining policy/case runs after the first skippable live-model failure.
  outer: for (const policy of policies) {
    for (const caseId of cases) {
      console.log(`compact-ab: running ${policy}/${caseId}`);
      const row = await runOne(runtime, policy, caseId);
      runs.push(row);
      if (skippableKindFromRow(row)) break outer;
    }
  }
  return runs;
}

async function finishCompactAbReport(report) {
  console.log(formatCompactAbReport(report));
  await writeReport(report);
  if (compactRecallPassed(report)) return;
  if (softSkipEnabled() && skippableOnlyFailure(report.runs)) {
    const failed = report.runs.find((row) => skippableKindFromRow(row));
    emitLiveModelSkip({
      kind: skippableKindFromRow(failed),
      detail: failed?.error ?? 'skippable live-model failure',
      env: process.env
    });
    return;
  }
  process.exit(1);
}

async function main() {
  if (provider === 'heuristic') {
    const report = {
      generatedAt: new Date().toISOString(),
      skipped: true,
      skipReason: 'RAW_AGENT_MODEL_PROVIDER=heuristic',
      runs: [],
      summary: summarizeCompactAbRuns([])
    };
    console.log(formatCompactAbReport(report));
    await writeReport(report);
    process.exitCode = 2; // Skipped is not a passing semantic evaluation.
    return;
  }

  // Third-party OpenAI-compatible APIs often reject response_format.
  if (!process.env.RAW_AGENT_USE_JSON_MODE?.trim()) {
    process.env.RAW_AGENT_USE_JSON_MODE = '0';
  }

  await probeOrSkipCredentials();

  console.log('compact-ab: env', formatRemoteEnvInspection(inspectRemoteEnv(process.env)));

  const policies = parsePolicyList(process.env.COMPACT_AB_POLICIES);
  const cases = parseCaseList(process.env.COMPACT_AB_CASES);
  const repoRoot = mkdtempSync(join(tmpdir(), 'ppeng-compact-ab-repo-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'ppeng-compact-ab-state-'));
  const runtime = new RawAgentRuntime({ repoRoot, stateDir });
  const adapterName = runtime.modelAdapter.name;

  let runs = [];
  try {
    runs = await runPolicyCaseLoop(runtime, policies, cases);
  } finally {
    await runtime.destroy();
  }

  await finishCompactAbReport({
    generatedAt: new Date().toISOString(),
    adapter: adapterName,
    model: process.env.RAW_AGENT_MODEL_NAME,
    runs,
    summary: summarizeCompactAbRuns(runs)
  });
}

main().catch(async (err) => {
  const kind = classifyLiveModelError(err);
  if (softSkipEnabled() && isSkippableLiveModelFailure(kind)) {
    await writeSkippedReport(`live model ${kind}: ${err instanceof Error ? err.message : String(err)}`);
    emitLiveModelSkip({
      kind,
      detail: err instanceof Error ? err.message : String(err),
      env: process.env
    });
    process.exit(0);
  }
  console.error(redactLiveModelSecrets(err instanceof Error ? err.message : err));
  process.exit(1);
});
