import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import {
  discoverPlugins,
  loadPluginFromDir,
  mergePlugins,
  pluginDirsFromEnv
} from '../dist/plugins/plugin-loader.js';
import { stableJsonHash, extractInputString } from '../dist/runtime/helpers.js';

test('plugin-loader: discovers agents/skills from plugin.json', (t) => {
  const root = createTempDir(t, 'plugin-root-');
  const pluginDir = join(root, 'demo-plugin');
  mkdirSync(join(pluginDir, 'agents'), { recursive: true });
  mkdirSync(join(pluginDir, 'skills', 'hello'), { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'demo', name: 'Demo Plugin', version: '0.1.0' })
  );
  writeFileSync(
    join(pluginDir, 'agents', 'helper.json'),
    JSON.stringify({
      id: 'demo-helper',
      name: 'Helper',
      role: 'assistant',
      instructions: 'Help users.',
      capabilities: ['chat']
    })
  );
  writeFileSync(
    join(pluginDir, 'skills', 'hello', 'SKILL.md'),
    '---\nname: hello\ndescription: Say hi\n---\n\n# Hello\n\nBe friendly.\n'
  );

  const loaded = loadPluginFromDir(pluginDir);
  assert.ok(loaded);
  assert.equal(loaded.manifest.id, 'demo');
  assert.equal(loaded.agents.length, 1);
  assert.equal(loaded.skills.length, 1);

  const merged = mergePlugins(discoverPlugins([root]));
  assert.ok(merged.agents.some((a) => a.id === 'demo-helper'));
  assert.equal(pluginDirsFromEnv({ RAW_AGENT_PLUGINS_DIR: `${root}:/tmp/x` }).length, 2);
});

test('runtime helpers: stableJsonHash is deterministic', () => {
  const a = stableJsonHash('bash', { command: 'ls', cwd: '.' });
  const b = stableJsonHash('bash', { cwd: '.', command: 'ls' });
  assert.equal(a, b);
  assert.equal(extractInputString({ path: '/tmp/x' }, 'path'), '/tmp/x');
});
