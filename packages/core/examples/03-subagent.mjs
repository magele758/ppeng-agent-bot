import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RawAgentRuntime } from '../dist/index.js';
import { ScriptedAdapter } from './_scripted-adapter.mjs';

const repoRoot = mkdtempSync(join(tmpdir(), 'ppeng-agent-repo-'));
let stateDir;
let runtime;
const cleanupDirs = () => {
  rmSync(repoRoot, { recursive: true, force: true });
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
};
process.once('exit', cleanupDirs);

try {
  stateDir = mkdtempSync(join(tmpdir(), 'ppeng-agent-state-'));
  runtime = new RawAgentRuntime({
    repoRoot,
    stateDir,
    modelAdapter: new ScriptedAdapter((input) => {
      const parts = input.messages.flatMap((m) => m.parts);
      const subResult = parts.find((p) => p.type === 'tool_result' && p.name === 'spawn_subagent');
      if (subResult) {
        return {
          stopReason: 'end',
          assistantParts: [{ type: 'text', text: `Parent sees: ${subResult.content}` }]
        };
      }

      // The child session created by spawn_subagent runs through this same
      // adapter with a fresh conversation, so match its seed prompt directly
      // instead of recursing into another spawn_subagent call.
      const isChildPrompt = parts.some(
        (p) => p.type === 'text' && p.text.includes('subagent-ok')
      );
      if (isChildPrompt) {
        return { stopReason: 'end', assistantParts: [{ type: 'text', text: 'subagent-ok' }] };
      }

      return {
        stopReason: 'tool_use',
        assistantParts: [
          {
            type: 'tool_call',
            toolCallId: 'sub1',
            name: 'spawn_subagent',
            input: { prompt: 'Reply with exactly: subagent-ok', role: 'research' }
          }
        ]
      };
    })
  });

  const session = runtime.createChatSession({
    title: 'Subagent demo',
    message: 'Delegate to subagent'
  });

  await runtime.runSession(session.id);
  console.log(runtime.getLatestAssistantText(session.id));
} finally {
  try {
    await runtime?.destroy();
  } finally {
    cleanupDirs();
  }
}
