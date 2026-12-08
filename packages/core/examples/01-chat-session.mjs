import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeuristicModelAdapter, RawAgentRuntime } from '../dist/index.js';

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
    modelAdapter: new HeuristicModelAdapter()
  });

  const session = runtime.createChatSession({
    title: 'Demo chat',
    message: '你好'
  });

  await runtime.runSession(session.id);
  console.log('Assistant:', runtime.getLatestAssistantText(session.id));
} finally {
  try {
    await runtime?.destroy();
  } finally {
    cleanupDirs();
  }
}
