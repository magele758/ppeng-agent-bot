import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('lifecycle session_start returns empty when unset', async () => {
  const { runLifecycleHook } = await import('../dist/hooks/lifecycle-hooks.js');
  const r = await runLifecycleHook(
    { ...process.env },
    { phase: 'session_start', sessionId: 's1' }
  );
  assert.deepEqual(r, {});
});

test('lifecycle pre_tool_use maps permissionDecision=deny to block', async (t) => {
  const { runLifecycleHook, lifecycleBlocks } = await import('../dist/hooks/lifecycle-hooks.js');
  const script = join(createTempDir(t, 'deny-hook-'), 'deny-hook.js');
  writeFileSync(
    script,
    'process.stdout.write(JSON.stringify({ permissionDecision: "deny", systemMessage: "nope" }));\n'
  );
  const r = await runLifecycleHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: script },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: {} }
  );
  assert.equal(lifecycleBlocks(r), true);
  assert.equal(r.permissionDecision, 'deny');
});

test('lifecycle stop hook parses Claude-style nested hookSpecificOutput', async (t) => {
  const { runLifecycleHook } = await import('../dist/hooks/lifecycle-hooks.js');
  const script = join(createTempDir(t, 'stop-hook-'), 'stop-hook.js');
  writeFileSync(
    script,
    'process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "ask", systemMessage: "verify" } }));\n'
  );
  const r = await runLifecycleHook(
    { ...process.env, RAW_AGENT_HOOK_STOP: script },
    { phase: 'stop', sessionId: 's1' }
  );
  assert.equal(r.permissionDecision, 'ask');
  assert.equal(r.systemMessage, 'verify');
});
