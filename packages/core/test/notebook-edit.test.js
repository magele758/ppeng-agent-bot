import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStateStore } from '../dist/storage.js';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { createToolServices } from '../dist/runtime/tool-services.js';

const AGENT = { id: 'general', name: 'general', role: 'general', instructions: '', capabilities: [] };

function makeBox() {
  const prevNotebook = process.env.RAW_AGENT_NOTEBOOK_TOOLS;
  process.env.RAW_AGENT_NOTEBOOK_TOOLS = '1';
  const dir = mkdtempSync(join(tmpdir(), 'notebook-edit-test-'));
  const store = new SqliteStateStore(join(dir, 'state.db'));
  const session = store.createSession({ title: 'nb', mode: 'chat', agentId: 'general' });
  const tools = createBuiltinTools(
    createToolServices({
      store,
      stateDir: dir,
      resolveSkillLoad: async () => ({}),
      resolveSkillSearch: async () => ({ content: '' }),
      unblockDependentTasks: async () => {},
      spawnSubagent: async () => '',
      spawnTeammate: async () => '',
      startBackgroundJob: async () => ({})
    })
  );
  const notebookEdit = tools.find((tool) => tool.name === 'notebook_edit');
  assert.ok(notebookEdit, 'notebook_edit tool must exist');
  const context = { repoRoot: dir, stateDir: dir, workspaceRoot: dir, session, agent: AGENT };
  return {
    dir,
    context,
    notebookEdit,
    close() {
      if (prevNotebook === undefined) delete process.env.RAW_AGENT_NOTEBOOK_TOOLS;
      else process.env.RAW_AGENT_NOTEBOOK_TOOLS = prevNotebook;
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('notebook_edit updates code and markdown cells and enforces target/index/type guards', async () => {
  const box = makeBox();
  try {
    const nbPath = join(box.dir, 'demo.ipynb');
    writeFileSync(
      nbPath,
      JSON.stringify({
        cells: [
          { cell_type: 'code', source: ['old'] },
          { cell_type: 'markdown', source: ['# title'] },
          { cell_type: 'raw', source: ['raw'] },
          null
        ]
      })
    );
    mkdirSync(join(box.dir, 'attachments', box.context.session.id), { recursive: true });
    writeFileSync(join(box.dir, 'attachments', box.context.session.id, 'att.ipynb'), JSON.stringify({ cells: [] }));

    const virtualRefusal = await box.notebookEdit.execute(box.context, {
      path: '@attachments/att-1/original.ipynb',
      cell_index: 0,
      source: 'x = 1'
    });
    assert.equal(virtualRefusal.ok, false);

    const physicalRefusal = await box.notebookEdit.execute(box.context, {
      path: `attachments/${box.context.session.id}/att.ipynb`,
      cell_index: 0,
      source: 'x = 1'
    });
    assert.equal(physicalRefusal.ok, false);

    const nonIpynb = await box.notebookEdit.execute(box.context, {
      path: 'demo.txt',
      cell_index: 0,
      source: 'x = 1'
    });
    assert.equal(nonIpynb.ok, false);

    const outOfRange = await box.notebookEdit.execute(box.context, {
      path: 'demo.ipynb',
      cell_index: 9,
      source: 'x = 1'
    });
    assert.equal(outOfRange.ok, false);

    const missingCell = await box.notebookEdit.execute(box.context, {
      path: 'demo.ipynb',
      cell_index: 3,
      source: 'x = 1'
    });
    assert.equal(missingCell.ok, false);

    const rawCell = await box.notebookEdit.execute(box.context, {
      path: 'demo.ipynb',
      cell_index: 2,
      source: 'x = 1'
    });
    assert.equal(rawCell.ok, false);

    const updated = await box.notebookEdit.execute(box.context, {
      path: 'demo.ipynb',
      cell_index: 0,
      source: 'a = 1\nb = 2'
    });
    assert.equal(updated.ok, true, updated.content);
    const parsed = JSON.parse(readFileSync(nbPath, 'utf8'));
    assert.deepEqual(parsed.cells[0].source, ['a = 1\n', 'b = 2']);

    const updatedMd = await box.notebookEdit.execute(box.context, {
      path: 'demo.ipynb',
      cell_index: 1,
      source: '# updated'
    });
    assert.equal(updatedMd.ok, true, updatedMd.content);
  } finally {
    box.close();
  }
});
