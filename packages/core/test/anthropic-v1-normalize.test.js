import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createAdapterFromProvider, normalizeProvider } from '../dist/model/provider-catalog.js';

test('官方 Anthropic 根地址自动补齐 /v1 并命中 POST /v1/messages，保留自定义中转路径 [AC:ftue-wave1-onboarding-and-modals#AC-1]', async () => {
  const official = normalizeProvider({
    id: 'prov_anth',
    name: 'Anthropic',
    kind: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-test',
    models: [{ id: 'claude-sonnet-4-5', enabled: true }]
  });
  assert.equal(official.baseUrl, 'https://api.anthropic.com/v1');

  const officialSlash = normalizeProvider({
    id: 'prov_anth_slash',
    name: 'Anthropic',
    kind: 'anthropic-compatible',
    baseUrl: 'https://api.anthropic.com/',
    apiKey: 'sk-ant-test',
    models: [{ id: 'claude-sonnet-4-5', enabled: true }]
  });
  assert.equal(officialSlash.baseUrl, 'https://api.anthropic.com/v1');

  const customProxy = normalizeProvider({
    id: 'prov_proxy',
    name: 'Custom Proxy',
    kind: 'anthropic-compatible',
    baseUrl: 'https://proxy.example.com/custom/anthropic',
    apiKey: 'sk-proxy',
    models: [{ id: 'claude-sonnet-4-5', enabled: true }]
  });
  assert.equal(customProxy.baseUrl, 'https://proxy.example.com/custom/anthropic');

  const hitPaths = [];
  const server = createServer((req, res) => {
    hitPaths.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok from v1' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 3 }
    }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const provider = normalizeProvider({
      id: 'prov_local_anth',
      name: 'Local Anthropic',
      kind: 'anthropic-compatible',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-ant-local',
      models: [{ id: 'claude-sonnet-4-5', enabled: true }]
    });
    const adapter = createAdapterFromProvider(provider, 'claude-sonnet-4-5');
    const turn = await adapter.runTurn({
      systemPrompt: 'test',
      messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }], createdAt: new Date().toISOString() }],
      tools: []
    });
    assert.deepEqual(hitPaths, ['POST /v1/messages']);
    assert.equal(turn.assistantParts[0]?.type, 'text');
    assert.equal(turn.assistantParts[0]?.text, 'ok from v1');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
