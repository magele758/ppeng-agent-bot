import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  RawAgentRuntime,
  ResourceOwnerStore,
  type RequestAuth
} from '@ppeng/agent-core';
import {
  listSettingsAreas,
  readSettingsArea,
  writeSettingsArea
} from '../../../packages/core/dist/tools/product-admin-settings.js';
import { Router } from '../dist/routing.js';
import { buildRoutePolicy } from '../dist/access/policy.js';
import { memoryRoutes } from '../dist/routes/memory.js';
import { botDaydreamRoutes } from '../dist/routes/bot-daydream.js';

async function fixture(t: TestContext) {
  const dir = createTempDir(t, 'memory-components-routes-');
  let sourceId = '';
  let nextCandidates: Array<Record<string, unknown>> = [];
  const runtime = new RawAgentRuntime({
    repoRoot: dir,
    stateDir: join(dir, 'state'),
    modelAdapter: {
      name: 'memory-components-http',
      async runTurn() {
        return { stopReason: 'end', assistantParts: [] };
      },
      async summarizeMessages() {
        return '';
      },
      async completeText() {
        return JSON.stringify({
          candidates:
            nextCandidates.length > 0
              ? nextCandidates
              : [
                  {
                    kind: 'memory',
                    action: 'revise',
                    targetMemoryId: 'amem_old_1',
                    content: 'Release service now uses port 9443 instead of 9090.',
                    category: 'fact',
                    reason: 'Updated configuration confirmed by user',
                    evidenceIds: [sourceId],
                    shareable: false
                  },
                  {
                    kind: 'memory',
                    content: 'Staging deploys run via pnpm run deploy:staging.',
                    category: 'fact',
                    reason: 'User confirmed staging command',
                    evidenceIds: [sourceId],
                    shareable: false
                  }
                ]
        });
      }
    }
  });

  const auth: RequestAuth = { isolate: false, labProxy: false, user: null, admin: true };
  const router = new Router({
    policy: buildRoutePolicy({ runtime, owners: new ResourceOwnerStore(runtime.store.db) }),
    readBody: async (req) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      return JSON.parse(Buffer.concat(chunks).toString() || '{}');
    }
  })
    .addAll(memoryRoutes(runtime))
    .addAll(botDaydreamRoutes(runtime));

  const server = createServer((req, res) => {
    void router
      .dispatch(req, res, new URL(req.url ?? '/', 'http://localhost'), auth)
      .then((found) => {
        if (!found) {
          res.statusCode = 404;
          res.end();
        }
      })
      .catch((error: { statusCode?: number; status?: number; message?: string }) => {
        res.statusCode = error.statusCode ?? error.status ?? 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: error.message ?? String(error) }));
      });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const request = (path: string, method = 'GET', body?: unknown) =>
    fetch(
      `${baseUrl}${path}`,
      body === undefined
        ? { method }
        : {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
          }
    );

  return {
    runtime,
    dir,
    request,
    setSource(id: string) {
      sourceId = id;
    },
    setCandidates(candidates: Array<Record<string, unknown>>) {
      nextCandidates = candidates;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await runtime.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('GET/PATCH /api/memory/settings validates and persists new memory component controls [AC:memory-components-upgrade#AC-7]', async (t) => {
  const f = await fixture(t);
  try {
    const initialRes = await f.request('/api/memory/settings');
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json()) as {
      settings: Record<string, unknown>;
      source: string;
    };
    assert.equal(initial.source, 'default');
    assert.equal(initial.settings.compilerMode, 'full');
    assert.equal(initial.settings.steeringMode, 'auto');
    assert.equal(initial.settings.wikiEnabled, true);
    assert.equal(initial.settings.wikiDir, undefined);

    const wikiDir = join(f.dir, 'my-obsidian-wiki');
    const patchRes = await f.request('/api/memory/settings', 'PATCH', {
      compilerMode: 'index',
      steeringMode: 'light',
      wikiEnabled: false,
      wikiDir
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      settings: Record<string, unknown>;
      source: string;
    };
    assert.equal(patched.source, 'ui');
    assert.equal(patched.settings.compilerMode, 'index');
    assert.equal(patched.settings.steeringMode, 'light');
    assert.equal(patched.settings.wikiEnabled, false);
    assert.equal(patched.settings.wikiDir, wikiDir);

    // Reload verifies persistence
    const reloadRes = await f.request('/api/memory/settings');
    assert.equal(reloadRes.status, 200);
    const reloaded = (await reloadRes.json()) as {
      settings: Record<string, unknown>;
      source: string;
    };
    assert.equal(reloaded.source, 'ui');
    assert.equal(reloaded.settings.compilerMode, 'index');
    assert.equal(reloaded.settings.steeringMode, 'light');
    assert.equal(reloaded.settings.wikiEnabled, false);
    assert.equal(reloaded.settings.wikiDir, wikiDir);

    // Clearing wikiDir with null works
    const clearRes = await f.request('/api/memory/settings', 'PATCH', {
      steeringMode: 'strict',
      wikiEnabled: true,
      wikiDir: null
    });
    assert.equal(clearRes.status, 200);
    const cleared = (await clearRes.json()) as { settings: Record<string, unknown> };
    assert.equal(cleared.settings.steeringMode, 'strict');
    assert.equal(cleared.settings.wikiEnabled, true);
    assert.equal(cleared.settings.wikiDir, undefined);

    // Rejects invalid modes, non-boolean wikiEnabled, null bytes, and sensitive paths
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { compilerMode: 'compact' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { steeringMode: 'turbo' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiEnabled: 'yes' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: 123 })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '/tmp/bad\0path' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '~/.ssh' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '~/.aws/credentials' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '~/.gnupg' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: join(homedir(), '.ssh') })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '/etc' })).status, 400);
  } finally {
    await f.close();
  }
});

test('POST /api/memory accepts optional verificationState, verificationEvidence, and tier and validates them [AC:memory-components-upgrade#AC-7]', async (t) => {
  const f = await fixture(t);
  try {
    const okRes = await f.request('/api/memory', 'POST', {
      scope: 'user.memory',
      key: 'deploy_port',
      value: '9443',
      verificationState: 'verified',
      verificationEvidence: 'Confirmed in production logs',
      tier: 'core'
    });
    assert.equal(okRes.status, 201);
    const created = (await okRes.json()) as { entry: { id: string; key: string; value: string } };
    assert.equal(created.entry.key, 'deploy_port');
    assert.equal(created.entry.value, '9443');

    assert.equal(
      (
        await f.request('/api/memory', 'POST', {
          scope: 'user.memory',
          key: 'bad_state',
          value: 'x',
          verificationState: 'unknown'
        })
      ).status,
      400
    );
    assert.equal(
      (
        await f.request('/api/memory', 'POST', {
          scope: 'user.memory',
          key: 'bad_evidence',
          value: 'x',
          verificationEvidence: 42
        })
      ).status,
      400
    );
    assert.equal(
      (
        await f.request('/api/memory', 'POST', {
          scope: 'user.memory',
          key: 'bad_tier',
          value: 'x',
          tier: 'hot'
        })
      ).status,
      400
    );
  } finally {
    await f.close();
  }
});

test('product-admin-settings memory area exposes and validates new memory fields [AC:memory-components-upgrade#AC-7]', async (t) => {
  const f = await fixture(t);
  try {
    const memoryArea = listSettingsAreas().find((area) => area.area === 'memory');
    assert.ok(memoryArea);
    for (const field of ['compilerMode', 'steeringMode', 'wikiEnabled', 'wikiDir']) {
      assert.ok(memoryArea.fields.includes(field), `missing field ${field}`);
    }

    const wikiDir = join(f.dir, 'admin-wiki');
    const written = writeSettingsArea(f.runtime.store, 'memory', {
      compilerMode: 'index',
      steeringMode: 'strict',
      wikiEnabled: false,
      wikiDir
    }).settings as Record<string, unknown>;
    assert.equal(written.compilerMode, 'index');
    assert.equal(written.steeringMode, 'strict');
    assert.equal(written.wikiEnabled, false);
    assert.equal(written.wikiDir, wikiDir);

    const readBack = readSettingsArea(f.runtime.store, 'memory').settings as Record<string, unknown>;
    assert.equal(readBack.wikiDir, wikiDir);

    assert.throws(() => writeSettingsArea(f.runtime.store, 'memory', { compilerMode: 'bad' }));
    assert.throws(() => writeSettingsArea(f.runtime.store, 'memory', { steeringMode: 'bad' }));
    assert.throws(() => writeSettingsArea(f.runtime.store, 'memory', { wikiEnabled: 'true' }));
    assert.throws(() => writeSettingsArea(f.runtime.store, 'memory', { wikiDir: '~/.ssh' }));
    assert.throws(() => writeSettingsArea(f.runtime.store, 'memory', { wikiDir: '/tmp/a\0b' }));
  } finally {
    await f.close();
  }
});

test('GET/PATCH /api/bots/:id/daydream/settings persists custom fields and runView exposes action/targetMemoryId [AC:memory-components-upgrade#AC-7]', async (t) => {
  const f = await fixture(t);
  try {
    const bot = f.runtime.createBot({ name: 'DaydreamTester' });

    const initialRes = await f.request(`/api/bots/${bot.id}/daydream/settings`);
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json()) as { settings: Record<string, unknown> };
    assert.equal(initial.settings.auditEnabled, true);
    assert.equal(initial.settings.wikiEnabled, true);

    const patchRes = await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', {
      settings: {
        focusGoal: 'Track production deployment ports and rollback commands',
        verbatimRules: ['Exact port numbers', 'Exact rollback commands'],
        auditEnabled: false,
        wikiEnabled: false
      }
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as { settings: Record<string, unknown> };
    assert.equal(patched.settings.focusGoal, 'Track production deployment ports and rollback commands');
    assert.deepEqual(patched.settings.verbatimRules, ['Exact port numbers', 'Exact rollback commands']);
    assert.equal(patched.settings.auditEnabled, false);
    assert.equal(patched.settings.wikiEnabled, false);

    // Reload persists values
    const reloaded = (await (await f.request(`/api/bots/${bot.id}/daydream/settings`)).json()) as {
      settings: Record<string, unknown>;
    };
    assert.equal(reloaded.settings.focusGoal, 'Track production deployment ports and rollback commands');
    assert.deepEqual(reloaded.settings.verbatimRules, ['Exact port numbers', 'Exact rollback commands']);
    assert.equal(reloaded.settings.auditEnabled, false);
    assert.equal(reloaded.settings.wikiEnabled, false);

    // Clearing focusGoal and verbatimRules removes them
    const clearedRes = await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', {
      settings: {
        enabled: true,
        focusGoal: '   ',
        verbatimRules: [],
        auditEnabled: true,
        wikiEnabled: true
      }
    });
    assert.equal(clearedRes.status, 200);
    const cleared = (await clearedRes.json()) as { settings: Record<string, unknown> };
    assert.equal(cleared.settings.focusGoal, undefined);
    assert.equal(cleared.settings.verbatimRules, undefined);
    assert.equal(cleared.settings.auditEnabled, true);
    assert.equal(cleared.settings.wikiEnabled, true);

    // Rejects invalid daydream extension inputs
    assert.equal(
      (await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', { settings: { auditEnabled: 'yes' } })).status,
      400
    );
    assert.equal(
      (await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', { settings: { wikiEnabled: 1 } })).status,
      400
    );
    assert.equal(
      (await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', { settings: { verbatimRules: 'not-array' } })).status,
      400
    );
    assert.equal(
      (await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', { settings: { verbatimRules: [123] } })).status,
      400
    );
    assert.equal(
      (await f.request(`/api/bots/${bot.id}/daydream/settings`, 'PATCH', { settings: { focusGoal: 'x'.repeat(501) } })).status,
      400
    );

    // Seed the existing Bot memory referenced by the revise candidate so ID validation accepts it.
    const canonical = f.runtime.store.getSession(bot.canonicalSessionId)!;
    f.runtime.store.agentMemory().set({
      id: 'amem_old_1',
      scope: 'user.memory',
      namespace: 'semantic',
      key: 'fact:release_port',
      value: 'Release service uses port 9090.',
      userId: typeof canonical.metadata?.userId === 'string' ? canonical.metadata.userId : undefined,
      tenantId: typeof canonical.metadata?.tenantId === 'string' ? canonical.metadata.tenantId : undefined,
      agentId: bot.agentId,
      importance: 0.7,
      source: 'dialogue_extract',
      confidence: 'medium'
    });
    // Verify runView exposes action (defaulting to 'create') and targetMemoryId
    const msg = f.runtime.store.appendMessage(bot.canonicalSessionId, 'user', [
      { type: 'text', text: 'Release service now uses port 9443 and staging deploys run via pnpm run deploy:staging.' }
    ]);
    f.setSource(msg.id);
    const today = new Date().toISOString().slice(0, 10);
    const triggerRes = await f.request(`/api/bots/${bot.id}/daydream/runs`, 'POST', { date: today });
    assert.equal(triggerRes.status, 202);

    let runs: Array<{
      id: string;
      status: string;
      outputs: Array<{ action?: string; targetMemoryId?: string; summary: string }>;
    }> = [];
    for (let i = 0; i < 100; i += 1) {
      const body = (await (await f.request(`/api/bots/${bot.id}/daydream/runs`)).json()) as { runs: typeof runs };
      runs = body.runs;
      if (runs.some((r) => r.status === 'completed')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(runs[0]?.status, 'completed');
    assert.equal(runs[0]?.outputs.length, 2);
    assert.equal(runs[0]?.outputs[0]?.action, 'revise');
    assert.equal(runs[0]?.outputs[0]?.targetMemoryId, 'amem_old_1');
    assert.equal(runs[0]?.outputs[1]?.action, 'create');
    assert.equal(runs[0]?.outputs[1]?.targetMemoryId, undefined);
  } finally {
    await f.close();
  }
});

test('GET /api/memory/wiki and POST /api/memory/wiki/repair consolidate and repair scoped wiki [AC:memory-components-upgrade#AC-7]', async (t) => {
  const f = await fixture(t);
  try {
    f.runtime.store.agentMemory().set({
      scope: 'user.memory',
      namespace: 'semantic',
      key: 'ops:deploy',
      value: 'Always run health checks after deploy. See [[ops]]',
      userId: 'wiki-user',
      importance: 0.85,
      source: 'user_explicit'
    });

    const repairRes = await f.request('/api/memory/wiki/repair', 'POST', {
      userId: 'wiki-user',
      consolidate: true
    });
    assert.equal(repairRes.status, 200);
    const repaired = (await repairRes.json()) as {
      wikiRoot: string;
      consolidate?: { totalPages: number };
      repair: { pageCount: number };
    };
    assert.ok(repaired.wikiRoot);
    assert.ok((repaired.consolidate?.totalPages ?? 0) >= 1);
    assert.ok(repaired.repair.pageCount >= 1);

    const listRes = await f.request('/api/memory/wiki?userId=wiki-user');
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { pages: Array<{ slug: string }>; indexMarkdown: string };
    assert.ok(listed.pages.some((p) => p.slug === 'ops'));
    assert.match(listed.indexMarkdown, /\[\[ops\]\]/);

    const pageRes = await f.request('/api/memory/wiki?userId=wiki-user&slug=ops');
    assert.equal(pageRes.status, 200);
    const pageBody = (await pageRes.json()) as { page: { slug: string; content: string } };
    assert.equal(pageBody.page.slug, 'ops');
    assert.match(pageBody.page.content, /health checks/);

    const missingRes = await f.request('/api/memory/wiki?userId=wiki-user&slug=nonexistent-page');
    assert.equal(missingRes.status, 404);

    // Rejects /System and / via PATCH /api/memory/settings using canonical validateWikiDir
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '/System' })).status, 400);
    assert.equal((await f.request('/api/memory/settings', 'PATCH', { wikiDir: '/' })).status, 400);
  } finally {
    await f.close();
  }
});
