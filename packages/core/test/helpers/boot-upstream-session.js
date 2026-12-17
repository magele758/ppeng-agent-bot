/**
 * Session fixture for upstream record/replay: temp dirs, a real replay server,
 * RawAgentRuntime wired at that base URL, and condition waits (no fixed sleep).
 */
import { createTempDir } from '../../../../scripts/test/helpers/create-temp-dir.mjs';
import { replayApiKey, startReplayServer } from '../../../agent-loop/dist/testing/upstream-replay.js';
import { RawAgentRuntime } from '../../dist/runtime.js';
import { writeModelFallbackSettings } from '../../dist/model/fallback-chain.js';
import { setCatalogDefaultRef, upsertProvider } from '../../dist/model/provider-catalog.js';
import { waitFor } from './settle.js';

/**
 * Poll `read` until it returns a truthy value. Throws when `timeoutMs` passes.
 * @param {() => unknown} read
 * @param {number | { timeoutMs?: number, intervalMs?: number }} [options]
 */
export async function waitForCondition(read, options = {}) {
  const timeoutMs = typeof options === 'number' ? options : options.timeoutMs ?? 20_000;
  const intervalMs = typeof options === 'number' ? 15 : options.intervalMs ?? 15;
  const value = await waitFor(read, { timeoutMs, intervalMs });
  if (!value) throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
  return value;
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{
 *   turns: unknown[],
 *   backupTurns?: unknown[],
 *   kind?: string,
 *   message?: string,
 *   title?: string,
 *   modelId?: string,
 * }} opts
 */
export async function bootUpstreamSession(t, opts) {
  const turns = opts?.turns;
  if (!Array.isArray(turns) || turns.length === 0) throw new Error('bootUpstreamSession requires turns');
  const kind = opts.kind ?? 'openai-compatible';
  if (kind !== 'openai-compatible') throw new Error(`bootUpstreamSession kind ${kind} is not supported`);

  const repoRoot = createTempDir(t, 'upstream-boot-repo-');
  const stateDir = createTempDir(t, 'upstream-boot-state-');
  const server = await startReplayServer(turns);
  const backup = opts.backupTurns ? await startReplayServer(opts.backupTurns) : undefined;
  const runtime = new RawAgentRuntime({ repoRoot, stateDir });
  let destroyed = false;
  const destroy = async () => {
    if (destroyed) return;
    destroyed = true;
    await runtime.destroy();
    await server.close();
    if (backup) await backup.close();
  };
  t.after(() => destroy());

  const modelId = opts.modelId ?? 'primary-model';
  upsertProvider(runtime.store, {
    id: 'prov-primary',
    name: 'prov-primary',
    kind,
    baseUrl: server.baseUrl,
    apiKey: replayApiKey(),
    useJsonMode: false,
    models: [{ id: modelId, enabled: true }]
  });
  if (backup) {
    upsertProvider(runtime.store, {
      id: 'prov-backup',
      name: 'prov-backup',
      kind,
      baseUrl: backup.baseUrl,
      apiKey: replayApiKey(),
      useJsonMode: false,
      models: [{ id: 'backup-model', enabled: true }]
    });
    writeModelFallbackSettings(runtime.store, {
      chain: [{ providerId: 'prov-backup', modelId: 'backup-model' }]
    }, {});
  }
  setCatalogDefaultRef(runtime.store, { providerId: 'prov-primary', modelId });

  const session = runtime.createChatSession({
    title: opts.title ?? 'upstream replay',
    message: opts.message ?? 'hi'
  });
  const chunks = [];
  return {
    runtime,
    server,
    backup,
    session,
    chunks,
    destroy,
    cancel: () => runtime.cancelSession(session.id),
    run: () => runtime.runSession(session.id, { onModelStreamChunk: (chunk) => chunks.push(chunk) }),
    waitForCondition: (read, timeoutMs) => waitForCondition(read, { timeoutMs })
  };
}
