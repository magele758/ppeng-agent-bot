import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAB_MODULE_IDS, RawAgentRuntime } from '@ppeng/agent-core';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { configRoutes } from '../dist/routes/config.js';
import { editionProfileRoutes } from '../dist/routes/edition-profile.js';

const env: NodeJS.ProcessEnv = {};

interface EditionBody {
  profile: string;
  enabledModules: string[];
  source: string;
  activeModules: string[];
  availableModules: string[];
}

interface EffectiveBody {
  items: unknown[];
  edition: EditionBody;
}

function modelAdapter() {
  return {
    name: 'edition-profile-http',
    async runTurn() {
      return { stopReason: 'end' as const, assistantParts: [] };
    },
    async summarizeMessages() {
      return '';
    }
  };
}

function listen(runtime: RawAgentRuntime) {
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: runtime.store.resourceOwners() }),
    readBody: async (request) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      return text ? JSON.parse(text) : {};
    }
  })
    .addAll(editionProfileRoutes(runtime, env))
    .addAll(configRoutes(runtime, {
      env,
      repoRoot: runtime.stateDir,
      storageCtx: { fallbacks: {} },
      domainsMounted: []
    }));
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    void router.dispatch(request, response, url).then((found) => {
      if (!found) {
        response.statusCode = 404;
        response.end();
      }
    }).catch((error: unknown) => {
      const status = error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number'
        ? error.statusCode
        : 500;
      const message = error instanceof Error ? error.message : String(error);
      response.statusCode = status;
      response.setHeader('content-type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error: message }));
    });
  });
  return server;
}

async function baseUrl(server: ReturnType<typeof listen>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: ReturnType<typeof listen>): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function request(url: string, body?: unknown): Promise<{ status: number; data: EditionBody & { error?: string } }> {
  const response = await fetch(url, body === undefined ? undefined : {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await response.json() as EditionBody & { error?: string };
  return { status: response.status, data };
}

test('default edition is standard and heavy modules stay inactive [AC:edition-profile-standard-lab#AC-1]', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edition-profile-http-'));
  const runtime = new RawAgentRuntime({ repoRoot: dir, stateDir: join(dir, 'state'), modelAdapter: modelAdapter() });
  const server = listen(runtime);
  try {
    const root = await baseUrl(server);
    const profile = await request(`${root}/api/edition/profile`);
    assert.equal(profile.status, 200);
    assert.equal(profile.data.profile, 'standard');
    assert.equal(profile.data.source, 'default');
    assert.deepEqual(profile.data.enabledModules, []);
    assert.deepEqual(profile.data.activeModules, []);
    assert.deepEqual(profile.data.availableModules, [...LAB_MODULE_IDS]);
    assert.equal(profile.data.activeModules.includes('self-heal'), false);

    const effective = await (await fetch(`${root}/api/config/effective`)).json() as EffectiveBody;
    assert.ok(Array.isArray(effective.items));
    assert.equal(effective.edition.profile, 'standard');
    assert.deepEqual(effective.edition.activeModules, []);
  } finally {
    await close(server);
    await runtime.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('edition profile switches, validates one module, mirrors effective config, and survives restart [AC:edition-profile-standard-lab#AC-4]', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edition-profile-restart-'));
  const stateDir = join(dir, 'state');
  const open = () => new RawAgentRuntime({ repoRoot: dir, stateDir, modelAdapter: modelAdapter() });
  let runtime = open();
  let server = listen(runtime);
  try {
    const root = await baseUrl(server);
    const switched = await request(`${root}/api/edition/profile`, { profile: 'lab' });
    assert.equal(switched.status, 200);
    assert.equal(switched.data.profile, 'lab');
    assert.equal(switched.data.source, 'kv');
    assert.deepEqual(switched.data.activeModules, [...LAB_MODULE_IDS]);

    const oneModule = await request(`${root}/api/edition/profile`, {
      profile: 'standard',
      enabledModules: ['factory']
    });
    assert.equal(oneModule.status, 200);
    assert.equal(oneModule.data.profile, 'standard');
    assert.deepEqual(oneModule.data.enabledModules, ['factory']);
    assert.deepEqual(oneModule.data.activeModules, ['factory']);

    const invalid = await request(`${root}/api/edition/profile`, { enabledModules: ['not-a-module'] });
    assert.equal(invalid.status, 400);
    assert.match(invalid.data.error ?? '', /Unknown lab module/);
    const still = await request(`${root}/api/edition/profile`);
    assert.deepEqual(still.data.enabledModules, ['factory']);
    assert.deepEqual(still.data.activeModules, ['factory']);

    const badProfile = await request(`${root}/api/edition/profile`, { profile: 'ultra' });
    assert.equal(badProfile.status, 400);
    assert.match(badProfile.data.error ?? '', /standard/);

    const effective = await (await fetch(`${root}/api/config/effective`)).json() as EffectiveBody;
    assert.equal(effective.edition.profile, 'standard');
    assert.equal(effective.edition.source, 'kv');
    assert.deepEqual(effective.edition.activeModules, ['factory']);
    assert.ok(effective.items.length > 0);

    await close(server);
    await runtime.destroy();
    runtime = open();
    server = listen(runtime);
    const againRoot = await baseUrl(server);
    const restored = await request(`${againRoot}/api/edition/profile`);
    assert.equal(restored.status, 200);
    assert.equal(restored.data.profile, 'standard');
    assert.equal(restored.data.source, 'kv');
    assert.deepEqual(restored.data.enabledModules, ['factory']);
    assert.deepEqual(restored.data.activeModules, ['factory']);

    await close(server);
    await runtime.destroy();
    const db = new DatabaseSync(join(stateDir, 'runtime.sqlite'), { readOnly: true });
    try {
      const row = db.prepare(`SELECT value_json FROM daemon_control WHERE key = 'edition_profile'`).get() as
        | { value_json: string }
        | undefined;
      assert.ok(row);
      assert.deepEqual(JSON.parse(row.value_json), { profile: 'standard', enabledModules: ['factory'] });
    } finally {
      db.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.destroy().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
