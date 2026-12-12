import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import {
  gatewayConfigPath,
  findGatewayConfigPath,
  loadGatewayChannelIdsSync,
} from '../../packages/core/dist/gateway-config-channels.js';
import { createTempDir } from './helpers/create-temp-dir.mjs';

beforeEach((t) => {
  for (const key of ['RAW_AGENT_GATEWAY_CONFIG', 'EVOLUTION_GATEWAY_CONFIG']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    delete process.env[key];
  }
});

test('gatewayConfigPath defaults to gateway.config.json even when an example exists', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  writeFileSync(join(repoRoot, 'gateway.config.example.json'), '{}');

  assert.equal(gatewayConfigPath(repoRoot), join(repoRoot, 'gateway.config.json'));
});

test('gatewayConfigPath trims and resolves the relative canonical path before the legacy path', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  process.env.RAW_AGENT_GATEWAY_CONFIG = '  custom-gateway.json  ';
  process.env.EVOLUTION_GATEWAY_CONFIG = 'legacy-gateway.json';

  assert.equal(gatewayConfigPath(repoRoot), join(repoRoot, 'custom-gateway.json'));
});

test('gatewayConfigPath preserves an absolute canonical path', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  const absolutePath = join(createTempDir(t, 'gateway-external'), 'absolute-gateway.json');
  process.env.RAW_AGENT_GATEWAY_CONFIG = absolutePath;

  assert.equal(gatewayConfigPath(repoRoot), absolutePath);
});

test('gatewayConfigPath uses the legacy path when the canonical setting is unset or blank', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  process.env.EVOLUTION_GATEWAY_CONFIG = '  legacy-gateway.json  ';
  const legacyPath = join(repoRoot, 'legacy-gateway.json');

  assert.equal(gatewayConfigPath(repoRoot), legacyPath);

  process.env.RAW_AGENT_GATEWAY_CONFIG = ' \t ';
  assert.equal(gatewayConfigPath(repoRoot), legacyPath);
});

test('findGatewayConfigPath prefers an existing explicit config to the default', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  const explicitPath = join(repoRoot, 'custom-gateway.json');
  writeFileSync(explicitPath, '{}');
  writeFileSync(join(repoRoot, 'gateway.config.json'), '{}');
  process.env.RAW_AGENT_GATEWAY_CONFIG = 'custom-gateway.json';

  assert.equal(findGatewayConfigPath(repoRoot), explicitPath);
});

test('findGatewayConfigPath uses an existing legacy config when the canonical setting is blank', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  const legacyPath = join(repoRoot, 'legacy-gateway.json');
  writeFileSync(legacyPath, '{}');
  process.env.RAW_AGENT_GATEWAY_CONFIG = ' \t ';
  process.env.EVOLUTION_GATEWAY_CONFIG = legacyPath;

  assert.equal(findGatewayConfigPath(repoRoot), legacyPath);
});

test('findGatewayConfigPath tries the default, then the example, when the explicit file is missing', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  const defaultPath = join(repoRoot, 'gateway.config.json');
  const examplePath = join(repoRoot, 'gateway.config.example.json');
  process.env.RAW_AGENT_GATEWAY_CONFIG = 'missing-gateway.json';
  writeFileSync(examplePath, '{}');

  assert.equal(findGatewayConfigPath(repoRoot), examplePath);

  writeFileSync(defaultPath, '{}');
  assert.equal(findGatewayConfigPath(repoRoot), defaultPath);
});

test('findGatewayConfigPath returns null when no config exists', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');

  assert.equal(findGatewayConfigPath(repoRoot), null);
});

test('loadGatewayChannelIdsSync reads the explicit config, normalizes IDs and ignores invalid entries', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  writeFileSync(join(repoRoot, 'gateway.config.json'), '{"channels":[{"id":"default"}]}');
  process.env.RAW_AGENT_GATEWAY_CONFIG = 'custom-gateway.json';
  writeFileSync(join(repoRoot, 'custom-gateway.json'), JSON.stringify({
    channels: [
      { id: 'search' },
      { id: ' \t browser \n ' },
      { id: 'browser' },
      { id: '' },
      { id: ' \t\n ' },
      { id: 42 },
      {},
      null,
    ],
  }));

  assert.deepEqual(loadGatewayChannelIdsSync(repoRoot), new Set(['search', 'browser']));
});

test('loadGatewayChannelIdsSync returns an empty set when no config exists', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');

  assert.deepEqual(loadGatewayChannelIdsSync(repoRoot), new Set());
});

test('loadGatewayChannelIdsSync returns an empty set when channels is missing', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  writeFileSync(join(repoRoot, 'gateway.config.json'), '{}');

  assert.deepEqual(loadGatewayChannelIdsSync(repoRoot), new Set());
});

test('loadGatewayChannelIdsSync returns an empty set on malformed JSON', (t) => {
  const repoRoot = createTempDir(t, 'gateway-config');
  writeFileSync(join(repoRoot, 'gateway.config.json'), '{"channels": [');

  assert.deepEqual(loadGatewayChannelIdsSync(repoRoot), new Set());
});
