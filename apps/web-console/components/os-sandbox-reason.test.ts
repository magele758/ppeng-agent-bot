import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTsxModuleLoader } from '../test-utils/tsx-module-loader.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const loader = createTsxModuleLoader({ webRoot: path.resolve(here, '..') });

function loadFile(file: string): Record<string, unknown> {
  return loader.load(file);
}

const ui = loadFile(path.join(here, 'ChatTurns.tsx')) as {
  ChatTurnFromMessage: React.ComponentType<Record<string, unknown>>;
};

function renderResult(content: string): string {
  return renderToStaticMarkup(
    React.createElement(ui.ChatTurnFromMessage, {
      m: {
        role: 'tool',
        parts: [{ type: 'tool_result', toolCallId: 'ssh-1', name: 'bash', ok: false, content }]
      }
    })
  );
}

test('the conversation shows why this shell stayed in the OS sandbox [AC:saved-sandbox-mode-constrains-shell#AC-2] [AC:saved-sandbox-mode-constrains-shell#AC-3] [AC:web-console-component-coverage#AC-2]', () => {
  const saved = renderResult('[os-sandbox:saved-os] This command ran inside the OS sandbox because the saved isolation mode is OS-level.');
  assert.match(saved, /data-testid="os-sandbox-reason"/);
  assert.match(saved, /系统级隔离/);
  assert.match(saved, /没有改成直接执行/);

  const auto = renderResult('ssh: Permission denied\n[os-sandbox:auto-strongest] strongest');
  assert.match(auto, /自动/);
  assert.match(auto, /没有改成直接执行/);

  const picked = renderResult('{"os_sandbox_note":"[os-sandbox:auto-model-os] picked"}');
  assert.match(picked, /这次命令选了系统级隔离/);

  const direct = renderResult('OpenSSH_9.0');
  assert.equal(direct.includes('data-testid="os-sandbox-reason"'), false);
  assert.equal(direct.includes('系统沙箱'), false);
});
