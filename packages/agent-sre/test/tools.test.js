/**
 * SRE tool unit tests. We mock global fetch so the tools never touch the
 * network — assertions focus on URL shape, header wiring, and friendly
 * error reporting when env vars are missing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  promQueryTool,
  lokiQueryTool,
  pagerDutyListTool,
  k8sGetTool,
  sreBundle,
} from '../dist/index.js';

function withFetchMock(handler, status = 200) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers = new Headers(init?.headers ?? {});
    calls.push({ url, headers, redirect: init?.redirect });
    const body = handler(url, init) ?? '{"ok":true}';
    return new Response(body, { status, headers: { 'content-type': 'application/json' } });
  };
  return {
    calls,
    restore: () => { globalThis.fetch = original; },
  };
}

function withEnv(vars, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve(fn()).finally(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

const ctx = { repoRoot: '/tmp', stateDir: '/tmp', agent: { id: 'a' }, session: { id: 's' } };

test('sreBundle exposes 4 tools and 2 agents', () => {
  assert.deepEqual(
    sreBundle.tools.map((t) => t.name).sort(),
    ['k8s_get', 'loki_query', 'pagerduty_list', 'prom_query']
  );
  assert.deepEqual(
    sreBundle.agents.map((a) => a.id).sort(),
    ['sre-oncall', 'sre-postmortem']
  );
  assert.equal(sreBundle.id, 'sre');
});

test('prom_query: friendly error when SRE_PROM_URL missing', async () => {
  await withEnv({ SRE_PROM_URL: undefined }, async () => {
    const r = await promQueryTool.execute(ctx, { query: 'up' });
    assert.equal(r.ok, false);
    assert.match(r.content, /SRE_PROM_URL/);
  });
});

test('prom_query: instant query hits /api/v1/query', async () => {
  const mock = withFetchMock(() => '{"data":[]}');
  try {
    await withEnv({ SRE_PROM_URL: 'http://prom.test/' }, async () => {
      const r = await promQueryTool.execute(ctx, { query: 'up' });
      assert.equal(r.ok, true);
    });
    assert.equal(mock.calls.length, 1);
    assert.match(mock.calls[0].url, /\/api\/v1\/query\?query=up$/);
    assert.equal(mock.calls[0].redirect, 'manual');
  } finally {
    mock.restore();
  }
});

test('prom_query: range query hits /api/v1/query_range with start/end/step', async () => {
  const mock = withFetchMock(() => '{}');
  try {
    await withEnv({ SRE_PROM_URL: 'http://prom.test' }, async () => {
      await promQueryTool.execute(ctx, {
        query: 'rate(http[5m])',
        start: '2026-01-01T00:00:00Z',
        end: '2026-01-01T01:00:00Z',
        step: '60s',
      });
    });
    assert.match(mock.calls[0].url, /\/api\/v1\/query_range/);
    assert.match(mock.calls[0].url, /step=60s/);
  } finally {
    mock.restore();
  }
});

test('prom_query: forwards Bearer token when SRE_PROM_TOKEN is set [AC:domain-tools-security#AC-1]', async () => {
  const mock = withFetchMock(() => '{}');
  try {
    await withEnv({ SRE_PROM_URL: 'http://prom.test', SRE_PROM_TOKEN: 'secret-token' }, async () => {
      await promQueryTool.execute(ctx, { query: 'up' });
      // Restating the configured base (any spelling) is still the configured server.
      await promQueryTool.execute(ctx, { query: 'up', base_url: 'HTTP://PROM.test:80/' });
      await promQueryTool.execute(ctx, { query: 'up', base_url: '' });
    });
    assert.deepEqual(
      mock.calls.map((c) => c.headers.get('authorization')),
      ['Bearer secret-token', 'Bearer secret-token', 'Bearer secret-token'],
    );
  } finally {
    mock.restore();
  }
});

const BEARER_TOOLS = [
  { tool: promQueryTool, urlVar: 'SRE_PROM_URL', tokenVar: 'SRE_PROM_TOKEN' },
  { tool: lokiQueryTool, urlVar: 'SRE_LOKI_URL', tokenVar: 'SRE_LOKI_TOKEN' },
];

for (const { tool, urlVar, tokenVar } of BEARER_TOOLS) {
  test(`${tool.name}: refuses any base_url other than ${urlVar} without making requests [AC:domain-tools-security#AC-1]`, async () => {
    const mock = withFetchMock(() => '{}');
    const foreign = [
      'http://evil.test',
      'http://127.0.0.1:8080',
      'http://169.254.169.254',
      'https://obs.test/tenant',
      'http://obs.test:8080/tenant',
      'http://obs.test/other',
      'http://obs.test/tenant/../other',
      'http://obs.test.evil.test/tenant',
      'not a url',
      'file:///etc/passwd',
      'http://user:hunter2@obs.test/tenant',
      'http://obs.test/tenant?x=1',
      'http://obs.test/tenant#x',
    ];
    try {
      await withEnv({ [urlVar]: 'http://obs.test/tenant', [tokenVar]: 'secret-token' }, async () => {
        for (const base_url of foreign) {
          const r = await tool.execute(ctx, { query: 'up', base_url });
          assert.equal(r.ok, false, base_url);
          assert.match(r.content, new RegExp(`base_url must match ${urlVar}`));
          assert.doesNotMatch(r.content, /secret-token|hunter2/);
        }
      });
      // Unauthenticated SSRF (no token configured) is also refused before any fetch.
      await withEnv({ [urlVar]: 'http://obs.test/tenant', [tokenVar]: undefined }, async () => {
        for (const base_url of ['http://127.0.0.1:8080', 'http://169.254.169.254', 'http://evil.test']) {
          const r = await tool.execute(ctx, { query: 'up', base_url });
          assert.equal(r.ok, false, base_url);
          assert.match(r.content, new RegExp(`base_url must match ${urlVar}`));
        }
      });
      await withEnv({ [urlVar]: undefined, [tokenVar]: 'secret-token' }, async () => {
        const r = await tool.execute(ctx, { query: 'up', base_url: 'http://obs.test/tenant' });
        assert.equal(r.ok, false);
        assert.match(r.content, new RegExp(`${urlVar} is not configured`));
      });
      assert.equal(mock.calls.length, 0);
    } finally {
      mock.restore();
    }
  });

  test(`${tool.name}: rejects malformed ${urlVar} and refuses HTTP 3xx redirects [AC:domain-tools-security#AC-1]`, async () => {
    await withEnv({ [urlVar]: 'http://user:hunter2@obs.test', [tokenVar]: 'secret-token' }, async () => {
      const r = await tool.execute(ctx, { query: 'up' });
      assert.equal(r.ok, false);
      assert.match(r.content, new RegExp(`^${urlVar} must be`));
      assert.doesNotMatch(r.content, /hunter2|secret-token/);
    });
    const mock = withFetchMock(() => '', 302);
    try {
      await withEnv({ [urlVar]: 'http://obs.test', [tokenVar]: 'secret-token' }, async () => {
        const r = await tool.execute(ctx, { query: 'up' });
        assert.equal(r.ok, false);
        assert.match(r.content, /redirect .* not allowed/i);
      });
      assert.equal(mock.calls.length, 1);
      assert.equal(mock.calls[0].redirect, 'manual');
    } finally {
      mock.restore();
    }
  });
}

test('loki_query: builds URL with query/limit/direction', async () => {
  const mock = withFetchMock(() => '{}');
  try {
    await withEnv({ SRE_LOKI_URL: 'http://loki.test' }, async () => {
      await lokiQueryTool.execute(ctx, {
        query: '{app="api"} |= "error"',
        limit: 50,
        direction: 'forward',
      });
    });
    const u = new URL(mock.calls[0].url);
    assert.equal(u.pathname, '/loki/api/v1/query_range');
    assert.equal(u.searchParams.get('query'), '{app="api"} |= "error"');
    assert.equal(u.searchParams.get('limit'), '50');
    assert.equal(u.searchParams.get('direction'), 'forward');
  } finally {
    mock.restore();
  }
});

test('loki_query: clamps limit to [1, 5000]', async () => {
  const mock = withFetchMock(() => '{}');
  try {
    await withEnv({ SRE_LOKI_URL: 'http://loki.test' }, async () => {
      await lokiQueryTool.execute(ctx, { query: 'x', limit: 99999 });
    });
    const u = new URL(mock.calls[0].url);
    assert.equal(u.searchParams.get('limit'), '5000');
  } finally {
    mock.restore();
  }
});

test('pagerduty_list: friendly error when SRE_PAGERDUTY_TOKEN missing', async () => {
  await withEnv({ SRE_PAGERDUTY_TOKEN: undefined }, async () => {
    const r = await pagerDutyListTool.execute(ctx, {});
    assert.equal(r.ok, false);
    assert.match(r.content, /SRE_PAGERDUTY_TOKEN/);
  });
});

test('pagerduty_list: defaults to triggered+acknowledged statuses with Token auth', async () => {
  const mock = withFetchMock(() => '{}');
  try {
    await withEnv({ SRE_PAGERDUTY_TOKEN: 't0k' }, async () => {
      await pagerDutyListTool.execute(ctx, {});
      await pagerDutyListTool.execute(ctx, { base_url: 'https://api.eu.pagerduty.com/' });
    });
    const u = new URL(mock.calls[0].url);
    assert.equal(u.origin, 'https://api.pagerduty.com');
    assert.equal(new URL(mock.calls[1].url).origin, 'https://api.eu.pagerduty.com');
    assert.equal(mock.calls[1].headers.get('authorization'), 'Token token=t0k');
    assert.deepEqual(u.searchParams.getAll('statuses[]'), ['triggered', 'acknowledged']);
    assert.equal(mock.calls[0].headers.get('authorization'), 'Token token=t0k');
  } finally {
    mock.restore();
  }
});

test('pagerduty_list: refuses any base_url that is not a PagerDuty API host and blocks redirects [AC:domain-tools-security#AC-2]', async () => {
  const mock = withFetchMock(() => '{}');
  try {
    await withEnv({ SRE_PAGERDUTY_TOKEN: 't0k' }, async () => {
      for (const base_url of [
        'https://pd.test',
        'http://api.pagerduty.com',
        'https://api.pagerduty.com:8443',
        'https://api.pagerduty.com.evil.test',
        'https://api.pagerduty.com@evil.test',
        'https://api.pagerduty.com/proxy',
      ]) {
        const r = await pagerDutyListTool.execute(ctx, { base_url });
        assert.equal(r.ok, false, base_url);
        assert.match(r.content, /base_url must be/);
      }
    });
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
  const redirectMock = withFetchMock(() => '', 302);
  try {
    await withEnv({ SRE_PAGERDUTY_TOKEN: 't0k' }, async () => {
      const r = await pagerDutyListTool.execute(ctx, {});
      assert.equal(r.ok, false);
      assert.match(r.content, /redirect .* not allowed/i);
    });
    assert.equal(redirectMock.calls[0].redirect, 'manual');
  } finally {
    redirectMock.restore();
  }
});

/**
 * Run k8s_get with no kubectl on PATH: accepted arguments get as far as
 * "kubectl not found", rejected ones never reach the spawn.
 */
async function k8sOutcome(args) {
  const r = await withEnv({ PATH: '/nonexistent-bin-only' }, () => k8sGetTool.execute(ctx, args));
  assert.equal(r.ok, false);
  return /kubectl not found/.test(r.content) ? 'spawned' : r.content;
}

test('k8s_get: rejects mutating verbs', async () => {
  const r = await k8sGetTool.execute(ctx, { resource: 'pods', verb: 'apply' });
  assert.equal(r.ok, false);
  assert.match(r.content, /not allowed/);
});

test('k8s_get: rejects flags outside the allow-list', async () => {
  const r = await k8sGetTool.execute(ctx, { resource: 'pods', flags: ['--force'] });
  assert.equal(r.ok, false);
  assert.match(r.content, /allow-list/);
});

test('k8s_get: returns ENOENT-friendly error when kubectl is missing', async () => {
  // We point at a guaranteed-absent binary by overriding PATH for this test.
  const r = await withEnv({ PATH: '/nonexistent-bin-only' }, async () =>
    k8sGetTool.execute(ctx, { resource: 'pods' })
  );
  assert.equal(r.ok, false);
  assert.match(r.content, /kubectl/);
});

test('k8s_get: accepts ordinary read-only calls', async () => {
  for (const args of [
    { resource: 'pods', namespace: 'prod', flags: ['-l', 'app=api', '--no-headers'] },
    { resource: 'pods', flags: ['--selector=app in (api,web)', '-A', '--show-labels'] },
    { resource: 'deploy', name: 'api', output: 'yaml' },
    { resource: 'pods,svc' },
    { resource: 'certificates.cert-manager.io' },
    { resource: 'clusterroles', name: 'system:node' },
    { resource: 'pods', name: 'secret-rotator-0', verb: 'describe' },
    { resource: 'externalsecrets' },
    { resource: 'deploy/api', verb: 'logs', flags: ['--tail', '50', '--since=5m', '-c', 'app', '--previous'] },
    { resource: 'events', namespace: 'prod', flags: ['--sort-by', '.lastTimestamp'] },
    { resource: 'pods', name: '', namespace: '', kubeconfig: '' },
  ]) {
    assert.equal(await k8sOutcome(args), 'spawned', JSON.stringify(args));
  }
});

test('k8s_get: rejects flags smuggled through positional arguments [AC:domain-tools-security#AC-4]', async () => {
  for (const args of [
    { resource: '--raw=/api/v1/secrets' },
    { resource: '--kubeconfig=/tmp/evil' },
    { resource: 'pods', name: '--raw=/api/v1/secrets' },
    { resource: 'pods', name: '--server=https://evil.test' },
    { resource: 'pods', namespace: '--token=x' },
    { resource: 'pods --raw=/api/v1/secrets' },
    { resource: ['pods'] },
    { resource: '' },
  ]) {
    assert.match(await k8sOutcome(args), /is not a valid/, JSON.stringify(args));
  }
});

test('k8s_get: refuses Secrets however the resource is spelled [AC:domain-tools-security#AC-4]', async () => {
  for (const resource of [
    'secret', 'secrets', 'Secrets', 'secrets.v1', 'secrets.v1.', 'secret/db', 'pods,secrets', 'pod/a,secret/db',
  ]) {
    for (const verb of ['get', 'describe']) {
      assert.match(await k8sOutcome({ resource, verb }), /Secrets/, `${verb} ${resource}`);
    }
  }
});

test('k8s_get: rejects extra positionals in name and flags [AC:domain-tools-security#AC-4]', async () => {
  assert.match(await k8sOutcome({ resource: 'pod/a', name: 'secret/db' }), /is not a valid/);
  for (const flags of [
    ['secret/db'],
    ['--no-headers', 'secret/db'],
    ['-A', 'secret/db'],
    ['--selector', 'app=api', 'secret/db'],
    ['--selector=app=api', 'secret/db'],
  ]) {
    assert.match(await k8sOutcome({ resource: 'pod/a', flags }), /unexpected argument/, flags.join(' '));
  }
});

test('k8s_get: rejects malformed or disallowed flags [AC:domain-tools-security#AC-4]', async () => {
  for (const flags of [
    ['--raw=/api/v1/secrets'],
    ['--kubeconfig', '/tmp/evil'],
    ['--server=https://evil.test'],
    ['-f', '/etc/passwd'],
    ['-ojsonpath={.data}'],
    ['--selector', '--raw=/api/v1/secrets'],
    ['--'],
  ]) {
    assert.match(await k8sOutcome({ resource: 'pods', flags }), /allow-list|needs a value/, flags.join(' '));
  }
  assert.match(await k8sOutcome({ resource: 'pods', flags: ['--selector'] }), /needs a value/);
});

test('k8s_get: rejects output formats outside the enum [AC:domain-tools-security#AC-4]', async () => {
  for (const output of ['jsonpath={.data}', 'go-template-file=/etc/passwd', 'custom-columns-file=/etc/passwd']) {
    assert.match(await k8sOutcome({ resource: 'pods', output }), /output .* is not allowed/);
  }
});

test('k8s_get: the caller cannot choose the kubeconfig [AC:domain-tools-security#AC-4]', async () => {
  // A kubeconfig can name an exec credential plugin, i.e. run any local command.
  assert.match(await k8sOutcome({ resource: 'pods', kubeconfig: '/tmp/evil' }), /SRE_KUBECONFIG/);
  assert.equal('kubeconfig' in k8sGetTool.inputSchema.properties, false);
});
