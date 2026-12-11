import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';

test('pre_tool_use hook blocks when process is killed on timeout (SIGTERM)', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'slow-hook-'), 'hook.js');
  writeFileSync(script, 'setInterval(() => {}, 1e9);\n');
  const r = await runToolHook(
    {
      ...process.env,
      RAW_AGENT_HOOK_PRE_TOOL: script,
      RAW_AGENT_HOOK_TIMEOUT_MS: '80'
    },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: { x: 1 } }
  );
  assert.equal(r.block, true);
  assert.ok(String(r.message || '').includes('hook'));
});

test('post_tool_use hook does not set block on timeout', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'slow-post-'), 'hook.js');
  writeFileSync(script, 'setInterval(() => {}, 1e9);\n');
  const r = await runToolHook(
    {
      ...process.env,
      RAW_AGENT_HOOK_POST_TOOL: script,
      RAW_AGENT_HOOK_TIMEOUT_MS: '80'
    },
    { phase: 'post_tool_use', tool: 'bash', sessionId: 's1', input: {}, ok: true, content: '' }
  );
  assert.equal(r.block, false);
});

// ── Additional tests ──

test('hook returns empty result when no script is configured', async () => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const r = await runToolHook(
    { ...process.env },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: {} }
  );
  assert.deepEqual(r, {});
});

test('hook returns empty result for post_tool_use with no script', async () => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const r = await runToolHook(
    { ...process.env },
    { phase: 'post_tool_use', tool: 'bash', sessionId: 's1', input: {}, ok: true, content: 'done' }
  );
  assert.deepEqual(r, {});
});

test('successful hook exits 0 with empty stdout', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'ok-hook-'), 'hook.js');
  writeFileSync(script, 'process.exit(0);\n');
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: script },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: { x: 1 } }
  );
  assert.equal(r.block, undefined);
  assert.equal(r.message, undefined);
});

test('hook that outputs JSON with block field', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'json-hook-'), 'hook.js');
  writeFileSync(script, `process.stdout.write(JSON.stringify({ block: true, message: 'not allowed' }));\n`);
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: script },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: {} }
  );
  assert.equal(r.block, true);
  assert.equal(r.message, 'not allowed');
});

test('hook that outputs JSON with input replacement', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'input-hook-'), 'hook.js');
  writeFileSync(script, `process.stdout.write(JSON.stringify({ input: { replaced: true } }));\n`);
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: script },
    { phase: 'pre_tool_use', tool: 'edit_file', sessionId: 's1', input: { original: true } }
  );
  assert.deepEqual(r.input, { replaced: true });
});

test('hook that outputs plain text returns it as message', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'text-hook-'), 'hook.js');
  writeFileSync(script, `process.stdout.write('some plain text output');\n`);
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_POST_TOOL: script },
    { phase: 'post_tool_use', tool: 'bash', sessionId: 's1', input: {}, ok: true, content: '' }
  );
  assert.equal(r.message, 'some plain text output');
});

test('hook with nonexistent script path returns spawn error', async () => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: '/nonexistent/path/hook-does-not-exist.js' },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: {} }
  );
  assert.ok(r.message);
  assert.ok(r.message.includes('hook') || r.message.includes('ENOENT') || r.message.includes('spawn'));
});

test('pre_tool_use hook that exits non-zero sets block=true', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'fail-pre-'), 'hook.js');
  writeFileSync(script, `process.stderr.write('denied'); process.exit(1);\n`);
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: script },
    { phase: 'pre_tool_use', tool: 'bash', sessionId: 's1', input: {} }
  );
  assert.equal(r.block, true);
  assert.ok(r.message);
});

test('post_tool_use hook that exits non-zero sets block=false', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'fail-post-'), 'hook.js');
  writeFileSync(script, `process.stderr.write('oops'); process.exit(1);\n`);
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_POST_TOOL: script },
    { phase: 'post_tool_use', tool: 'bash', sessionId: 's1', input: {}, ok: true, content: '' }
  );
  assert.equal(r.block, false);
});

test('hook receives payload on stdin as JSON', async (t) => {
  const { runToolHook } = await import('../dist/tools/tool-hooks.js');
  const script = join(createTempDir(t, 'echo-hook-'), 'hook.js');
  writeFileSync(script, `
    let data = '';
    process.stdin.on('data', c => data += c);
    process.stdin.on('end', () => {
      const p = JSON.parse(data);
      process.stdout.write(JSON.stringify({ message: 'tool=' + p.tool }));
    });
  `);
  const r = await runToolHook(
    { ...process.env, RAW_AGENT_HOOK_PRE_TOOL: script },
    { phase: 'pre_tool_use', tool: 'my_tool', sessionId: 's1', input: { val: 42 } }
  );
  assert.equal(r.message, 'tool=my_tool');
});

test('post_tool_use normalizes nested output while preserving explicit top-level fields', async (t) => {
  const { runLifecycleHook } = await import('../dist/hooks/lifecycle-hooks.js');
  const script = join(createTempDir(t, 'post-hook-'), 'hook.js');
  const hookSpecificOutput = {
    permissionDecision: 'allow',
    updatedInput: { changed: true },
    systemMessage: 'nested message'
  };
  const output = JSON.stringify({ hookSpecificOutput, systemMessage: 'explicit message' });
  writeFileSync(script, `process.stdout.write(${JSON.stringify(output)});\n`);
  const result = await runLifecycleHook(
    { RAW_AGENT_HOOK_POST_TOOL: script },
    { phase: 'post_tool_use', tool: 'my_tool', sessionId: 's1', input: {}, ok: true }
  );

  assert.deepEqual(result.hookSpecificOutput, hookSpecificOutput);
  assert.equal(result.permissionDecision, 'allow');
  assert.equal(result.block, false);
  assert.deepEqual(result.updatedInput, { changed: true });
  assert.deepEqual(result.input, { changed: true });
  assert.equal(result.systemMessage, 'explicit message');
});
