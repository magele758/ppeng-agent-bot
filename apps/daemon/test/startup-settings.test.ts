import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createProcessRegistry, freePort } from '../../../scripts/e2e-lifecycle.mjs';
import { envForEphemeralDaemon } from '../../../scripts/spawn-utils.mjs';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

const serverEntry = fileURLToPath(new URL('../dist/server.js', import.meta.url));
const roles = ['erp-clerk', 'ha-operator', 'sre-oncall', 'sre-postmortem', 'stock-analyst', 'stock-screener'];
const domainTools = ['erp_get', 'ha_get_state', 'prom_query', 'quote_get'];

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

test('daemon initializes missing loop settings and preserves Lab settings on restart [AC:simplify-hotpath-and-cleanup#AC-7]', async (t) => {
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
  });
  await withDaemon(stateDir, async () => {
    assert.deepEqual(persisted(), saved);
  });
});

test('daemon lists domain options and mounts agents only when enabled [AC:simplify-hotpath-and-cleanup#AC-8]', async (t) => {
  const stateDir = createTempDir(t, 'domain-opt-in');
  const domainIds = ['erp', 'homeiot', 'sre', 'stock'];
  const persisted = () => readState(stateDir, db => db.prepare('SELECT id FROM agents ORDER BY id').all()
    .map(row => String(row.id)).filter(id => roles.includes(id)));
  await withDaemon(stateDir, async request => {
    const configuration = await request('runtime-capabilities');
    assert.deepEqual(configuration.settings.domains, []);
    assert.deepEqual(configuration.availableDomains.map(({ id }: { id: string }) => id).sort(), domainIds);
    assert.deepEqual(persisted(), []);

    const exposedRoles = async () => (await request('agents')).agents.map(({ id }: { id: string }) => id)
      .filter((id: string) => roles.includes(id)).sort();
    const exposedTools = async () => (await request('tools')).tools.map(({ name }: { name: string }) => name)
      .filter((name: string) => domainTools.includes(name)).sort();
    assert.deepEqual(await exposedRoles(), []);
    assert.deepEqual(await exposedTools(), []);

    await request('runtime-capabilities', { domains: domainIds });
    // Mounting must finish before the response so creating a session by id works
    // even when the caller never refreshes the agent roster.
    assert.deepEqual(persisted(), roles);
    assert.deepEqual(await exposedRoles(), roles);
    assert.deepEqual(await exposedTools(), domainTools);

    await request('runtime-capabilities', { domains: [] });
    assert.deepEqual(await exposedRoles(), []);
    assert.deepEqual(await exposedTools(), []);
    assert.deepEqual(persisted(), roles);
  });
});

test('saved domain selection takes precedence over environment fallback [AC:simplify-hotpath-and-cleanup#AC-8]', async (t) => {
  const stateDir = createTempDir(t, 'domain-env-fallback');
  const persisted = () => readState(stateDir, db => db.prepare('SELECT id FROM agents ORDER BY id').all()
    .map(row => String(row.id)).filter(id => roles.includes(id)));
  await withDaemon(stateDir, async request => {
    assert.deepEqual(persisted(), []);
    assert.deepEqual((await request('runtime-capabilities')).settings.domains, []);
  }, { STOCK_API_KEY: 'fixture' });
  await withDaemon(stateDir, async request => {
    assert.deepEqual(persisted(), ['stock-analyst', 'stock-screener']);
    await request('runtime-capabilities', { domains: ['erp'] });
  }, { RAW_AGENT_DOMAINS: 'stock' });
  await withDaemon(stateDir, async request => {
    assert.deepEqual(persisted(), ['erp-clerk', 'stock-analyst', 'stock-screener']);
    assert.deepEqual((await request('runtime-capabilities')).settings.domains, ['erp']);
  }, { RAW_AGENT_DOMAINS: 'sre,homeiot' });
});
