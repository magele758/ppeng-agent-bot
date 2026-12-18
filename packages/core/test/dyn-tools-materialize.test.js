import test from 'node:test';
import assert from 'node:assert/strict';
import { createTempDir } from '../../../scripts/test/helpers/create-temp-dir.mjs';
import { materializePtcCellTool, inheritHarvestedToolSafety, DynToolError } from '../dist/dyn-tools/index.js';

function context(t) {
  const dir = createTempDir(t, 'dyn-materialize-');
  return {
    repoRoot: dir,
    stateDir: dir,
    session: {
      id: 's1',
      title: 't',
      mode: 'chat',
      status: 'idle',
      agentId: 'main',
      background: false,
      todo: [],
      metadata: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    agent: { id: 'main', name: 'Main', role: 'assistant', instructions: '', capabilities: [] }
  };
}

function record(code) {
  return {
    name: 'add_one',
    description: 'add',
    inputSchema: { type: 'object', properties: { x: { type: 'number' } } },
    kind: 'ptc_cell',
    source: { code },
    scope: 'session.scratch',
    status: 'active',
    stats: { uses: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

const bashTool = {
  name: 'bash',
  description: 'shell',
  inputSchema: { type: 'object' },
  approvalMode: 'always',
  sideEffectLevel: 'system',
  execute: async () => ({ ok: true, content: 'should-not-run' })
};

test('ptc_cell materialize: return args.x + 1', async (t) => {
  const tool = materializePtcCellTool(record('return args.x + 1'), {
    getAuthorizedTools: () => [bashTool]
  });
  const result = await tool.execute(context(t), { x: 1 });
  assert.equal(result.ok, true);
  const body = JSON.parse(result.content);
  assert.equal(body.result, 2);
  assert.equal(tool.sideEffectLevel, 'none');
  assert.equal(tool.approvalMode, 'never');
});

test('harvested tool inherits highest inner PTC sideEffect (never auto)', () => {
  const riskyRead = {
    name: 'read_file',
    description: 'r',
    inputSchema: {},
    approvalMode: 'never',
    sideEffectLevel: 'workspace',
    ptc: { kind: 'read' },
    execute: async () => ({ ok: true, content: '' })
  };
  const unused = inheritHarvestedToolSafety([bashTool, riskyRead], 'return args.x + 1');
  assert.equal(unused.approvalMode, 'never');
  assert.equal(unused.sideEffectLevel, 'none');
  const safety = inheritHarvestedToolSafety(
    [bashTool, riskyRead],
    'return await read_file({ path: "x" })'
  );
  assert.equal(safety.approvalMode, 'always');
  assert.equal(safety.sideEffectLevel, 'workspace');
  const tool = materializePtcCellTool(record('return await read_file({ path: "x" })'), {
    getAuthorizedTools: () => [bashTool, riskyRead],
    previewAuthorizedTools: [bashTool, riskyRead]
  });
  assert.equal(tool.approvalMode, 'always');
  assert.equal(tool.sideEffectLevel, 'workspace');
  assert.notEqual(tool.approvalMode, 'auto');
});

test('ptc_cell materialize: bash is not in namespace (AE4)', async (t) => {
  const tool = materializePtcCellTool(record('return await bash({ command: "echo hi" })'), {
    getAuthorizedTools: () => [bashTool]
  });
  const result = await tool.execute(context(t), {});
  assert.equal(result.ok, false);
  assert.match(result.content, /bash|not defined|undefined|PTC|forbidden|is not a function/i);
});

test('empty code refuses materialize', () => {
  assert.throws(
    () => materializePtcCellTool(record(''), { getAuthorizedTools: () => [] }),
    (err) => err instanceof DynToolError && err.code === 'empty_code'
  );
});
