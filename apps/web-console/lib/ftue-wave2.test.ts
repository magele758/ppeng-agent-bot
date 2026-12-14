import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  botSurfaceSendGuard,
  createdGroupRoomId,
  isTerminalSseEvent,
  mergeFirstTaskExample,
  resolveStreamFinishedStatus,
  workspacePatchRevertsOnFailure
} from './ftue-wave2.ts';
import { approvalPreview } from './approval-preview.ts';

const webRoot = path.resolve(import.meta.dirname, '..');

test('Bot surface exposes WorkspacePicker in composer dock [AC:ftue-wave2-workspace-races-mobile#AC-1]', () => {
  const playPanel = fs.readFileSync(path.join(webRoot, 'components', 'PlayPanel.tsx'), 'utf8');
  assert.match(playPanel, /<WorkspacePicker[\s\S]*binding=\{chat\.workspaceBinding\}/);
  // WorkspacePicker must NOT be gated inside {!botSurface ? ...}
  const dockSection = playPanel.slice(playPanel.indexOf('const renderComposerDock'), playPanel.indexOf('const renderAttachPanel'));
  assert.ok(dockSection.includes('<WorkspacePicker'), 'WorkspacePicker must live in renderComposerDock');
  assert.doesNotMatch(dockSection, /chat-composer-dock--empty/);
});

test('Four race guards protect workspace save, bot loading, SSE EOF, and first-task draft [AC:ftue-wave2-workspace-races-mobile#AC-2]', () => {
  // 1. Workspace save rollback decision
  assert.equal(workspacePatchRevertsOnFailure(3, 3), true);
  assert.equal(workspacePatchRevertsOnFailure(2, 3), false);

  // 2. Default Bot loading / failure send guard (never fall through to chat creation)
  assert.equal(
    botSurfaceSendGuard({ playSurface: 'bot', selectedSessionId: null, botId: '', botLoadState: 'loading' }),
    'loading'
  );
  assert.equal(
    botSurfaceSendGuard({ playSurface: 'bot', selectedSessionId: null, botId: '', botLoadState: 'error' }),
    'error'
  );
  assert.equal(
    botSurfaceSendGuard({ playSurface: 'bot', selectedSessionId: 'sess-1', botId: '', botLoadState: 'loading' }),
    null
  );
  assert.equal(
    botSurfaceSendGuard({ playSurface: 'bot', selectedSessionId: null, botId: 'bot-1', botLoadState: 'ready' }),
    null
  );
  assert.equal(
    botSurfaceSendGuard({ playSurface: 'chat', selectedSessionId: null, botId: '', botLoadState: 'loading' }),
    null
  );

  // 3. SSE terminal event detection & interrupted-sync status
  assert.equal(isTerminalSseEvent('result'), true);
  assert.equal(isTerminalSseEvent('done'), true);
  assert.equal(isTerminalSseEvent('error'), true);
  assert.equal(isTerminalSseEvent('model'), false);
  assert.equal(isTerminalSseEvent('ready'), false);

  const clean = resolveStreamFinishedStatus(true, {
    okText: '已发送',
    interruptedText: '连接已中断，已重新同步最新进度'
  });
  assert.deepEqual(clean, { text: '已发送', ok: true, err: false });

  const interrupted = resolveStreamFinishedStatus(false, {
    okText: '已发送',
    interruptedText: '连接已中断，已重新同步最新进度'
  });
  assert.deepEqual(interrupted, { text: '连接已中断，已重新同步最新进度', ok: false, err: true });

  // 4. First-task example preserves non-empty draft instead of overwriting
  assert.equal(mergeFirstTaskExample('', '示例任务：'), '示例任务：');
  assert.equal(mergeFirstTaskExample('   ', '示例任务：'), '示例任务：');
  assert.equal(mergeFirstTaskExample('我的背景资料', '示例任务：'), '我的背景资料\n\n示例任务：');
  assert.equal(mergeFirstTaskExample('示例任务：', '示例任务：'), '示例任务：');

  // Verify usePlayChat defers noteBotFirstTaskSent until after network confirmation
  const hookSrc = fs.readFileSync(path.join(webRoot, 'components', 'usePlayChat.ts'), 'utf8');
  const beginStreamSlice = hookSrc.slice(hookSrc.indexOf('const beginStreamTurn'), hookSrc.indexOf('const commonBody'));
  assert.equal(beginStreamSlice.includes('noteBotFirstTaskSent'), false);
});

test('Mobile 390px removes double-ellipsis stack, wraps reply actions, and aligns 6-tab rail [AC:ftue-wave2-workspace-races-mobile#AC-3]', () => {
  const railSrc = fs.readFileSync(path.join(webRoot, 'components', 'shell', 'Rail.tsx'), 'utf8');
  assert.doesNotMatch(railSrc, /data-testid="mobile-tools-toggle"[^>]*>•••</);
  assert.match(railSrc, /data-testid="mobile-tools-toggle"/);

  const glassCss = fs.readFileSync(path.join(webRoot, 'styles', 'glass.css'), 'utf8');
  const mobileCss = fs.readFileSync(path.join(webRoot, 'styles', 'mobile.css'), 'utf8');
  // Floating header actions must be hidden when collapsed on mobile so only one header menu exists
  assert.match(
    glassCss + '\n' + mobileCss,
    /\.chat-panel-header--floating:has\(\.chat-panel-header__mobile-toggle\):not\(\.is-mobile-open\)\s+\.chat-panel-header__actions\s*\{\s*display:\s*none;/
  );
  // Reply action row wraps cleanly on mobile
  assert.match(mobileCss, /\.chat-turn__actions\s*\{[^}]*flex-wrap:\s*wrap/);
  // Bottom nav icon slot has fixed height so all 6 tabs align on one horizontal baseline
  assert.match(mobileCss, /\.lab-rail__icon\s*\{[^}]*height:\s*20px/);
});

test('Approval preview shows write_file/edit_file snippets, count, busy/error feedback, and clear stop/steer copy [AC:ftue-wave2-workspace-races-mobile#AC-4]', () => {
  const writePrev = approvalPreview({ path: 'README.md', content: '# Hello World\nLine 2' });
  assert.equal(writePrev.target, 'README.md');
  assert.equal(writePrev.content, '# Hello World\nLine 2');
  assert.equal(writePrev.editSnippet, null);

  const editPrev = approvalPreview({ path: 'src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' });
  assert.equal(editPrev.target, 'src/app.ts');
  assert.deepEqual(editPrev.editSnippet, { before: 'const a = 1;', after: 'const a = 2;' });

  // Secrets stay redacted in write_file / edit_file previews
  const secretEdit = approvalPreview({ path: '.env', apiKey: 'top-secret', oldText: 'a', newText: 'b' });
  assert.equal(JSON.stringify(secretEdit).includes('top-secret'), false);

  const bannerSrc = fs.readFileSync(path.join(webRoot, 'components', 'ApprovalBanner.tsx'), 'utf8');
  assert.equal(bannerSrc.includes('.catch(() => undefined)'), false);
  assert.match(bannerSrc, /role="alert"/);

  const chatSectionSrc = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'chat', 'ChatSection.tsx'), 'utf8');
  assert.match(chatSectionSrc, /\/cancel[\s\S]*\.catch\(/);

  const zhPlay = fs.readFileSync(path.join(webRoot, 'lib', 'i18n', 'messages', 'zh', 'play.ts'), 'utf8');
  assert.equal(zhPlay.includes('下一枪'), false);
});

test('Group creation extracts room id for auto-open and hints host selection [AC:ftue-wave2-workspace-races-mobile#AC-5]', () => {
  assert.equal(createdGroupRoomId({ room: { id: 'room_123', title: 'Test' } }), 'room_123');
  assert.equal(createdGroupRoomId({ id: 'room_456' }), 'room_456');
  assert.equal(createdGroupRoomId({ room: {} }), undefined);
  assert.equal(createdGroupRoomId(null), undefined);

  const formSrc = fs.readFileSync(path.join(webRoot, 'components', 'sections', 'agents', 'BotGroupCreateForm.tsx'), 'utf8');
  assert.match(formSrc, /createdGroupRoomId/);
  assert.match(formSrc, /groupHostHint|groupHostBadge/);

  const playPanel = fs.readFileSync(path.join(webRoot, 'components', 'PlayPanel.tsx'), 'utf8');
  assert.match(playPanel, /<BotGroupCreateForm[\s\S]*setOpenGroupId\(/);
});
