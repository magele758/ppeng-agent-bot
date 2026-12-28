import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RawAgentRuntime, readRuntimeCapabilities } from '@ppeng/agent-core';
import { createProcessRegistry, freePort } from '../../../scripts/e2e-lifecycle.mjs';
import { envForEphemeralDaemon } from '../../../scripts/spawn-utils.mjs';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { installedDomainBundles } from '../dist/domain-loader.js';
import { hasPersistedLoopSettings, readLoopSettings, writeLoopSettings } from '../dist/loop-settings.js';
import { loopRoutes } from '../dist/routes/loop.js';
import { miscRoutes } from '../dist/routes/misc.js';
import { runtimeCapabilitiesRoutes } from '../dist/routes/runtime-capabilities.js';

const serverEntry = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const roles = ['erp-clerk', 'ha-operator', 'sre-oncall', 'sre-postmortem', 'stock-analyst', 'stock-screener'];
const domainTools = ['erp_get', 'ha_get_state', 'prom_query', 'quote_get'];
const domainIds = ['erp', 'homeiot', 'sre', 'stock'];
const stubAdapter = {
  name: 'startup-settings-test',
  async runTurn() {
    return { stopReason: 'end' as const, assistantParts: [] };
  },
  async summarizeMessages() {
    return '';
  }
};

async function withDaemon(
  stateDir: string,
  run: (request: (path: string, patch?: object) => Promise<any>) => Promise<void>,
  env: NodeJS.ProcessEnv = {}
) {
  const registry = createProcessRegistry({ graceMs: 1_000 });
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  registry.spawnService('daemon', process.execPath, [serverEntry], {
    cwd: stateDir,
    env: {
      ...envForEphemeralDaemon({ PATH: process.env.PATH }),
      RAW_AGENT_STATE_DIR: stateDir,
      RAW_AGENT_DAEMON_PORT: String(port),
      RAW_AGENT_E2E_ISOLATE: '1',
      RAW_AGENT_AGENTS_SKILLS: '0',
      RAW_AGENT_SELF_HEAL_AUTO_START: '0',
      EVOLUTION_AUTO_START: '0',
      ...env
    }
  });
  try {
    const deadline = Date.now() + 15_000;
    while (true) {
      registry.assertAlive();
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => undefined);
      if (response?.ok) {
        await response.body?.cancel();
        break;
      }
      assert.ok(Date.now() < deadline, 'test daemon did not start');
      await delay(50);
    }
    await run(async (path, patch) => {
      const response = await fetch(`${baseUrl}/api/${path}`, {
        ...(patch && { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }),
        signal: AbortSignal.timeout(5_000)
      });
      const body = await response.text();
      assert.ok(response.ok, `${path}: ${response.status} ${body}`);
      return JSON.parse(body);
    });
  } catch (error) {
    registry.dumpLogs();
    throw error;
  } finally {
    await registry.cleanup();
  }
}

function readState<T>(stateDir: string, query: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(stateDir, 'runtime.sqlite'), { readOnly: true });
  try {
    return query(db);
  } finally {
    db.close();
  }
}

async function withEnv(patch: NodeJS.ProcessEnv, run: () => Promise<void>) {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(patch)) {
    previous[key] = process.env[key];
    const value = patch[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const key of Object.keys(patch)) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function invoke(runtime: RawAgentRuntime, method: string, pattern: string, body?: unknown) {
  const routes = [
    ...loopRoutes(runtime),
    ...runtimeCapabilitiesRoutes(runtime),
    ...miscRoutes(runtime, { pkgName: 'test', pkgVersion: '0' })
  ];
  const route = routes.find((entry) => entry.method === method && entry.pattern === pattern);
  assert.ok(route, `${method} ${pattern}`);
  let payload: any;
  await route.handler({
    response: {
      setHeader() {},
      end(text: string) {
        payload = JSON.parse(text);
      }
    },
    readBody: async () => body
  } as never);
  return payload;
}

async function withRuntime(
  stateDir: string,
  run: (runtime: RawAgentRuntime) => Promise<void>,
  env: NodeJS.ProcessEnv = {}
) {
  await withEnv({
    RAW_AGENT_DOMAINS: undefined,
    STOCK_API_KEY: undefined,
    ...env
  }, async () => {
    const runtime = new RawAgentRuntime({
      repoRoot: stateDir,
      stateDir,
      domainBundles: installedDomainBundles(),
      modelAdapter: stubAdapter
    });
    try {
      runtime.store.transaction(() => hasPersistedLoopSettings(runtime.store)
        ? readLoopSettings(runtime.store)
        : writeLoopSettings(runtime.store, {}));
      await run(runtime);
    } finally {
      await runtime.destroy();
    }
  });
}

function persistedRoles(stateDir: string) {
  return readState(stateDir, db => db.prepare('SELECT id FROM agents ORDER BY id').all()
    .map(row => String(row.id)).filter(id => roles.includes(id)));
}

test('daemon initializes missing loop settings and preserves Lab settings and domain mounts on restart [AC:simplify-hotpath-and-cleanup#AC-7] [AC:simplify-hotpath-and-cleanup#AC-8]', async (t) => {
  const stateDir = createTempDir(t, 'loop-settings-restart');
  const persisted = () => readState(stateDir, db => db.prepare("SELECT value_json, updated_at FROM daemon_control WHERE key = 'loop_settings'").get());
  let saved: ReturnType<typeof persisted>;
  await withDaemon(stateDir, async request => {
    const initial = persisted();
    assert.ok(initial);
    const defaults = JSON.parse(String(initial.value_json));
    assert.equal(defaults.kernelVariant, 'agent-loop');
    assert.equal(defaults.assemblyPreset, 'max');
    await request('loop/settings', { kernelVariant: 'ppeng', assemblyPreset: 'mini', inboxOverflowCap: 7 });
    saved = persisted();
    const custom = JSON.parse(String(saved?.value_json));
    assert.equal(custom.kernelVariant, 'ppeng');
    assert.equal(custom.assemblyPreset, 'mini');
    assert.equal(custom.inboxOverflowCap, 7);

    const initialCaps = await request('runtime-capabilities');
    assert.deepEqual(initialCaps.settings.domains, []);
    assert.deepEqual(initialCaps.availableDomains.map(({ id }: { id: string }) => id).sort(), domainIds);
    assert.deepEqual(persistedRoles(stateDir), []);

    // Exercise live mounting through the real daemon HTTP server before response returns.
    await request('runtime-capabilities', { domains: ['sre'] });
    assert.deepEqual(persistedRoles(stateDir), ['sre-oncall', 'sre-postmortem']);
    const mountedAgents = (await request('agents')).agents.map(({ id }: { id: string }) => id).filter((id: string) => roles.includes(id)).sort();
    const mountedTools = (await request('tools')).tools.map(({ name }: { name: string }) => name).filter((name: string) => domainTools.includes(name)).sort();
    assert.deepEqual(mountedAgents, ['sre-oncall', 'sre-postmortem']);
    assert.deepEqual(mountedTools, ['prom_query']);
  });
  await withDaemon(stateDir, async request => {
    assert.deepEqual(persisted(), saved);
    assert.deepEqual((await request('runtime-capabilities')).settings.domains, ['sre']);
    assert.deepEqual(persistedRoles(stateDir), ['sre-oncall', 'sre-postmortem']);
    const restartedAgents = (await request('agents')).agents.map(({ id }: { id: string }) => id).filter((id: string) => roles.includes(id)).sort();
    const restartedTools = (await request('tools')).tools.map(({ name }: { name: string }) => name).filter((name: string) => domainTools.includes(name)).sort();
    assert.deepEqual(restartedAgents, ['sre-oncall', 'sre-postmortem']);
    assert.deepEqual(restartedTools, ['prom_query']);

    await request('runtime-capabilities', { domains: [] });
    const unmountedAgents = (await request('agents')).agents.map(({ id }: { id: string }) => id).filter((id: string) => roles.includes(id)).sort();
    const unmountedTools = (await request('tools')).tools.map(({ name }: { name: string }) => name).filter((name: string) => domainTools.includes(name)).sort();
    assert.deepEqual(unmountedAgents, []);
    assert.deepEqual(unmountedTools, []);
  });
});

test('daemon lists domain options and mounts agents only when enabled [AC:simplify-hotpath-and-cleanup#AC-8]', async (t) => {
  const stateDir = createTempDir(t, 'domain-opt-in');
  await withRuntime(stateDir, async runtime => {
    const configuration = await invoke(runtime, 'GET', '/api/runtime-capabilities');
    assert.deepEqual(configuration.settings.domains, []);
    assert.deepEqual(configuration.availableDomains.map(({ id }: { id: string }) => id).sort(), domainIds);
    assert.deepEqual(persistedRoles(stateDir), []);

    const exposedRoles = async () => (await invoke(runtime, 'GET', '/api/agents')).agents.map(({ id }: { id: string }) => id)
      .filter((id: string) => roles.includes(id)).sort();
    const exposedTools = async () => (await invoke(runtime, 'GET', '/api/tools')).tools.map(({ name }: { name: string }) => name)
      .filter((name: string) => domainTools.includes(name)).sort();
    assert.deepEqual(await exposedRoles(), []);
    assert.deepEqual(await exposedTools(), []);

    await invoke(runtime, 'PATCH', '/api/runtime-capabilities', { domains: domainIds });
    // Mounting must finish before the response so creating a session by id works
    // even when the caller never refreshes the agent roster.
    assert.deepEqual(persistedRoles(stateDir), roles);
    assert.deepEqual(await exposedRoles(), roles);
    assert.deepEqual(await exposedTools(), domainTools);

    await invoke(runtime, 'PATCH', '/api/runtime-capabilities', { domains: [] });
    assert.deepEqual(await exposedRoles(), []);
    assert.deepEqual(await exposedTools(), []);
    assert.deepEqual(persistedRoles(stateDir), roles);
  });
});

test('saved domain selection takes precedence over environment fallback [AC:simplify-hotpath-and-cleanup#AC-8]', async (t) => {
  const stateDir = createTempDir(t, 'domain-env-fallback');
  await withRuntime(stateDir, async runtime => {
    assert.deepEqual(persistedRoles(stateDir), []);
    assert.deepEqual(readRuntimeCapabilities(runtime.store).domains, []);
    assert.deepEqual((await invoke(runtime, 'GET', '/api/runtime-capabilities')).settings.domains, []);
  }, { STOCK_API_KEY: 'fixture' });
  await withRuntime(stateDir, async runtime => {
    assert.deepEqual(persistedRoles(stateDir), ['stock-analyst', 'stock-screener']);
    await invoke(runtime, 'PATCH', '/api/runtime-capabilities', { domains: ['erp'] });
  }, { RAW_AGENT_DOMAINS: 'stock' });
  await withRuntime(stateDir, async runtime => {
    assert.deepEqual(persistedRoles(stateDir), ['erp-clerk', 'stock-analyst', 'stock-screener']);
    assert.deepEqual((await invoke(runtime, 'GET', '/api/runtime-capabilities')).settings.domains, ['erp']);
  }, { RAW_AGENT_DOMAINS: 'sre,homeiot' });
});
