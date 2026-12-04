import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RawAgentRuntime, runAutoCompact } from '../dist/index.js';
import { buildAttachmentCard, ATTACHMENT_CARD_TITLE } from '../dist/ingestion/attachment-card.js';
import { withAttachmentContent } from '../dist/ingestion/message-attachments.js';
import { chatAttachmentTool } from '../dist/tools/chat-attachment-tool.js';
import { searchChatAttachmentTool } from '../dist/tools/search-chat-attachment-tool.js';
import { createBuiltinTools } from '../dist/tools/builtin-tools.js';
import { TOOL_GROUPS, toolGroup } from '../dist/tools/tool-exposure.js';
import { authorizeToolsForSession } from '../dist/turn/resolve-turn-tools.js';
import { continuationSummaryInstruction } from '../dist/session/context-sources.js';
import { resolveAttachmentVirtualPath } from '../dist/workspace/attachment-path.js';
import {
  SandboxManager,
  attachmentBwrapArgs,
  attachmentSeatbeltRules,
  buildSeatbeltProfile,
  withAttachmentIsolation
} from '../dist/sandbox/os-sandbox.js';

const b64 = (text) => Buffer.from(text).toString('base64');
const upload = async (runtime, sid, fileName, text) =>
  (await runtime.ingestAttachmentBase64(sid, { fileName, dataBase64: b64(text) })).attachment;

function setup(t, label = 'multiturn') {
  const root = mkdtempSync(join(tmpdir(), `${label}-`));
  const opts = { repoRoot: root, stateDir: root };
  const runtime = new RawAgentRuntime(opts);
  t.after(async () => {
    await runtime.destroy();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, opts, runtime };
}

const cardText = (messages) =>
  messages
    .findLast((m) => m.role === 'user')
    .parts.filter((p) => p.type === 'text' && p.text.startsWith(ATTACHMENT_CARD_TITLE))
    .map((p) => p.text)
    .join('\n');

const ctx = (runtime, root, sid) => ({
  session: runtime.getSession(sid),
  stateDir: root,
  repoRoot: root,
  workspaceRoot: root,
  agent: { id: 'test' }
});

test('压缩与重启后导航卡仍在，同名多版本可区分，草稿与跨会话不混入 [AC:unlimited-file-multiturn-extract#AC-3]', async (t) => {
  const { root, opts, runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 'cards' }).id;
  const other = runtime.createChatSession({ title: 'other' }).id;
  const v1 = await upload(runtime, sid, 'quote.csv', 'item,price\nold,1\n');
  runtime.sendUserMessage(sid, '第一版', { attachmentIds: [v1.id] });
  const v2 = await upload(runtime, sid, 'quote.csv', 'item,price\nnew,2\n');
  runtime.sendUserMessage(sid, '第二版', { attachmentIds: [v2.id] });
  const draft = await upload(runtime, sid, 'draft-secret.txt', 'PRIVATE DRAFT');
  const foreign = await upload(runtime, other, 'foreign.txt', 'OTHER SESSION');
  runtime.sendUserMessage(other, 'other', { attachmentIds: [foreign.id] });
  for (let i = 0; i < 8; i++)
    runtime.store.appendMessage(sid, 'assistant', [{ type: 'text', text: 'padding '.repeat(100) }]);
  runtime.sendUserMessage(sid, '继续追问之前的文档');
  const compacted = await runAutoCompact({
    store: runtime.store,
    session: runtime.getSession(sid),
    agent: { id: 'general', name: 'general', role: 'assistant', instructions: '', capabilities: [] },
    force: true,
    tokenThreshold: 1,
    keepRecent: 2,
    summarize: async () => 'summary without attachment names'
  });
  assert.equal(compacted.didCompact, true);

  const verify = (store, label) => {
    const view = withAttachmentContent(store.foldMessages(sid), sid, store, 1_000_000);
    const card = cardText(view);
    assert.ok(card, `${label}: 最新 user 消息应带导航卡`);
    assert.ok(card.includes(v1.id) && card.includes(v2.id), `${label}: 两个版本 id 都在`);
    assert.match(card, /v1\/2/);
    assert.match(card, /v2\/2 latest/);
    assert.ok(!card.includes(draft.id) && !card.includes('draft-secret'), `${label}: 草稿不混入`);
    assert.ok(!card.includes(foreign.id) && !card.includes('foreign.txt'), `${label}: 其他会话不混入`);
  };
  verify(runtime.store, 'compacted');
  await runtime.destroy();
  const restored = new RawAgentRuntime(opts);
  t.after(() => restored.destroy());
  verify(restored.store, 'restarted');
});

test('旧 4 参 withAttachmentContent 兼容，导航卡受 token 预算约束并保留最新版本 [AC:unlimited-file-multiturn-extract#AC-3]', async (t) => {
  const { runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 'budget' }).id;
  const ids = [];
  for (let i = 0; i < 30; i++) {
    const file = await upload(runtime, sid, `report-${i}-${'x'.repeat(40)}.csv`, 'a,b\n1,2\n');
    runtime.sendUserMessage(sid, `q${i}`, { attachmentIds: [file.id] });
    ids.push(file.id);
  }
  const small = buildAttachmentCard({ store: runtime.store, sessionId: sid, maxTokens: 300 });
  assert.ok(small.includes(ids.at(-1)), '最新附件保留');
  assert.ok(!small.includes(ids[0]), '预算不足时丢最早的');
  assert.match(small, /earlier attachments omitted/);
  const full = buildAttachmentCard({ store: runtime.store, sessionId: sid, maxTokens: 8000 });
  assert.ok(ids.every((id) => full.includes(id)));
  const view = withAttachmentContent(runtime.store.foldMessages(sid), sid, runtime.store, 1_000_000);
  assert.ok(cardText(view).includes(ids.at(-1)));
  assert.equal(buildAttachmentCard({ store: runtime.store, sessionId: runtime.createChatSession({ title: 'empty' }).id }), undefined);
});

test('摘要指令要求保留附件 id/文件名与已读范围 [AC:unlimited-file-multiturn-extract#AC-3]', () => {
  const text = continuationSummaryInstruction();
  assert.match(text, /id, file name and version of every sent attachment/);
  assert.match(text, /already been read/);
});

test('读取工具走窗口、校验原件完整性并围栏输出；草稿与跨会话被拒 [AC:unlimited-file-multiturn-extract#AC-4]', async (t) => {
  const { root, runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 'read' }).id;
  const other = runtime.createChatSession({ title: 'other' }).id;
  const lines = Array.from({ length: 4000 }, (_, i) => `line-${i + 1}-${'z'.repeat(40)}`).join('\n');
  const big = await upload(runtime, sid, 'big.txt', lines);
  runtime.sendUserMessage(sid, '看大文件', { attachmentIds: [big.id] });
  const draft = await upload(runtime, sid, 'draft.txt', 'DRAFT');
  const reader = chatAttachmentTool(runtime.store);
  const window = await reader.execute(ctx(runtime, root, sid), { id: big.id, startLine: 3000, lineCount: 2 });
  assert.equal(window.ok, true, window.content);
  const body = JSON.parse(window.content);
  assert.equal(body.integrity, 'ok');
  assert.match(body.content, /«external /);
  assert.match(body.content, /line-3001-/);
  assert.doesNotMatch(body.content, /line-1-/);
  assert.equal((await reader.execute(ctx(runtime, root, sid), { id: draft.id, startLine: 0 })).ok, false);
  assert.equal((await reader.execute(ctx(runtime, root, other), { id: big.id, startLine: 0 })).ok, false);

  appendFileSync(join(root, runtime.store.getAttachment(big.id).localRelPath), '\ntampered');
  const tampered = JSON.parse((await reader.execute(ctx(runtime, root, sid), { id: big.id, startLine: 0, lineCount: 1 })).content);
  assert.equal(tampered.integrity, 'original_modified');
});

test('搜索工具限定本会话已发送附件并围栏、带游标字段 [AC:unlimited-file-multiturn-extract#AC-5]', async (t) => {
  const { root, runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 'search' }).id;
  const other = runtime.createChatSession({ title: 'other' }).id;
  const mine = await upload(runtime, sid, 'mine.txt', `${'filler\n'.repeat(30000)}needle-alpha here\n`);
  runtime.sendUserMessage(sid, 'mine', { attachmentIds: [mine.id] });
  const draft = await upload(runtime, sid, 'draft.txt', 'needle-alpha in draft');
  const foreign = await upload(runtime, other, 'foreign.txt', 'needle-alpha foreign');
  runtime.sendUserMessage(other, 'x', { attachmentIds: [foreign.id] });
  const search = searchChatAttachmentTool(runtime.store);
  const all = await search.execute(ctx(runtime, root, sid), { query: 'needle-alpha' });
  assert.equal(all.ok, true, all.content);
  const parsed = JSON.parse(all.content);
  assert.match(parsed.results, /«external /);
  assert.ok(parsed.scanned, 'scanned 统计在');
  assert.ok(!parsed.results.includes('foreign') && !parsed.results.includes('in draft'));
  assert.match(parsed.results, /needle-alpha here/);
  assert.equal((await search.execute(ctx(runtime, root, sid), { id: draft.id, query: 'needle' })).ok, false);
  assert.equal((await search.execute(ctx(runtime, root, sid), { id: foreign.id, query: 'needle' })).ok, false);
  assert.equal((await search.execute(ctx(runtime, root, sid), {})).ok, false);
});

test('无 bash 受限角色在有已发送附件时获得读取与搜索工具 [AC:unlimited-file-multiturn-extract#AC-6]', async (t) => {
  const { runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 'persona' }).id;
  const bare = runtime.createChatSession({ title: 'persona-bare' }).id;
  const file = await upload(runtime, sid, 'doc.txt', 'hello');
  runtime.sendUserMessage(sid, 'doc', { attachmentIds: [file.id] });
  const stub = (name) => ({ name, description: name, inputSchema: { type: 'object' }, approvalMode: 'never', sideEffectLevel: 'none', async execute() { return { ok: true, content: '' }; } });
  const tools = ['read_file', 'bash', 'read_chat_attachment', 'search_chat_attachment'].map(stub);
  const agent = { id: 'persona', name: 'persona', role: 'assistant', instructions: '', capabilities: [], allowedTools: ['read_file'] };
  const names = (sessionId) =>
    authorizeToolsForSession({ env: {}, tools, agent, session: runtime.getSession(sessionId), settingsStore: runtime.store }).tools.map((x) => x.name).sort();
  assert.deepEqual(names(sid), ['read_chat_attachment', 'read_file', 'search_chat_attachment']);
  assert.deepEqual(names(bare), ['read_file'], '没有已发送附件时不放行');
  assert.equal(toolGroup('search_chat_attachment').id, 'execution');
  assert.equal(toolGroup('read_chat_attachment').id, 'execution');
  assert.equal(TOOL_GROUPS.find((g) => g.id === 'execution').tier, 1);
  const builtin = createBuiltinTools({ chatAttachmentStore: runtime.store });
  const search = builtin.find((x) => x.name === 'search_chat_attachment');
  assert.equal(search.approvalMode, 'never');
  assert.equal(search.sideEffectLevel, 'none');
  assert.deepEqual(search.ptc, { kind: 'read' });
});

test('@attachments 虚拟只读路径放行本会话文件，拒绝写入、越权与逃逸 [AC:unlimited-file-multiturn-extract#AC-6]', async (t) => {
  const { root, runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 'virtual' }).id;
  const other = runtime.createChatSession({ title: 'other' }).id;
  const mine = await upload(runtime, sid, 'notes.txt', 'alpha\nbeta needle\ngamma\n');
  runtime.sendUserMessage(sid, 'mine', { attachmentIds: [mine.id] });
  const draft = await upload(runtime, sid, 'draft.txt', 'DRAFT');
  const foreign = await upload(runtime, other, 'foreign.txt', 'FOREIGN');
  runtime.sendUserMessage(other, 'x', { attachmentIds: [foreign.id] });
  const derived = join(root, 'attachments', sid, mine.id, 'derived');
  mkdirSync(derived, { recursive: true });
  writeFileSync(join(derived, 'sheet-1.json'), '{"ok":true}');
  writeFileSync(join(root, 'secret.txt'), 'SECRET');
  symlinkSync(join(root, 'secret.txt'), join(derived, 'escape.txt'));
  symlinkSync(join(root, 'attachments', other), join(derived, 'cross'));

  const context = ctx(runtime, root, sid);
  const resolve = (path) => resolveAttachmentVirtualPath(context, runtime.store, path);
  assert.equal(resolve(`@attachments/${mine.id}/original`).ok, true);
  assert.equal(resolve(`@attachments/${mine.id}/original.txt`).ok, true);
  assert.equal(resolve(`@attachments/${mine.id}/derived/sheet-1.json`).ok, true);
  for (const bad of [
    `@attachments/${draft.id}/original`,
    `@attachments/${foreign.id}/original`,
    `@attachments/${mine.id}/derived/../original`,
    `@attachments/${mine.id}/derived/escape.txt`,
    `@attachments/${mine.id}/derived/cross/${foreign.id}/original.txt`,
    `@attachments/${mine.id}/../${foreign.id}/original`,
    '@attachments/'
  ]) {
    assert.equal(resolve(bad).ok, false, bad);
  }

  const tools = Object.fromEntries(createBuiltinTools({ chatAttachmentStore: runtime.store }).map((x) => [x.name, x]));
  const read = await tools.read_file.execute(context, { path: `@attachments/${mine.id}/original` });
  assert.equal(read.ok, true, read.content);
  assert.match(read.content, /beta needle/);
  assert.equal((await tools.read_file.execute(context, { path: `@attachments/${foreign.id}/original` })).ok, false);
  const grep = await tools.grep_files.execute(context, { pattern: 'needle', path: `@attachments/${mine.id}/original` });
  assert.match(grep.content, /needle/);
  const glob = await tools.glob_files.execute(context, { pattern: `@attachments/${mine.id}/derived/*.json` });
  assert.match(glob.content, /sheet-1\.json/);
  const listed = await tools.workspace_list.execute(context, { path: '@attachments' });
  assert.ok(listed.content.includes(mine.id) && !listed.content.includes(foreign.id) && !listed.content.includes(draft.id));
  for (const [name, args] of [
    ['write_file', { path: `@attachments/${mine.id}/original`, content: 'x' }],
    ['edit_file', { path: `@attachments/${mine.id}/original`, oldText: 'alpha', newText: 'omega' }]
  ]) {
    const refused = await tools[name].execute(context, args);
    assert.equal(refused.ok, false);
    assert.match(refused.content, /read-only/);
  }
  assert.match(readFileSync(join(root, runtime.store.getAttachment(mine.id).localRelPath), 'utf8'), /alpha/);
});

test('Seatbelt/bwrap 参数：先屏蔽全部附件与图片再只读放行本会话 [AC:unlimited-file-multiturn-extract#AC-6]', () => {
  const rules = attachmentSeatbeltRules('/state/attachments', 'sess-1');
  assert.deepEqual(rules.filter((r) => r.startsWith('(')), [
    '(deny file-read* (subpath "/state/attachments"))',
    '(allow file-read* (subpath "/state/attachments/sess-1"))',
    '(deny file-write* (subpath "/state/attachments"))',
    '(deny file-write* (subpath "/state/attachments/sess-1"))',
    '(deny file-read* (subpath "/state/images"))',
    '(deny file-write* (subpath "/state/images"))'
  ]);
  assert.deepEqual(attachmentSeatbeltRules(undefined, 'sess-1'), []);
  assert.deepEqual(attachmentSeatbeltRules('/state/attachments', '../evil'), []);
  const profile = buildSeatbeltProfile('/state', '/home/u', true, { root: '/state/attachments', sessionId: 'sess-1' });
  // workspace 在 stateDir 之上时，附件规则必须排在 workspace 放行之后才会生效
  assert.ok(profile.indexOf('(allow file-write* (subpath "/state"))') < profile.indexOf('(deny file-read* (subpath "/state/attachments"))'));
  assert.ok(profile.indexOf('(deny file-read* (subpath "/state/attachments"))') < profile.indexOf('(allow file-read* (subpath "/state/attachments/sess-1"))'));
  assert.ok(!buildSeatbeltProfile('/state', '/home/u', true).includes('attachments'));

  const exists = () => true;
  assert.deepEqual(attachmentBwrapArgs('/state/attachments', 'sess-1', exists), [
    '--tmpfs', '/state/attachments',
    '--ro-bind', '/state/attachments/sess-1', '/state/attachments/sess-1',
    '--tmpfs', '/state/images'
  ]);
  assert.deepEqual(attachmentBwrapArgs('/state/attachments', 'sess-1', (p) => p === '/state/attachments'), ['--tmpfs', '/state/attachments']);
  assert.deepEqual(attachmentBwrapArgs('/state/attachments', 'sess-1', () => false), []);
  assert.deepEqual(attachmentBwrapArgs('/state/attachments', undefined, exists), []);
});

test('默认布局下常规文件工具禁止跨会话读取或改写 stateDir/attachments，且超长单行有界读取 [AC:unlimited-file-multiturn-extract#AC-3] [AC:unlimited-file-multiturn-extract#AC-4] [AC:unlimited-file-multiturn-extract#AC-6]', async (t) => {
  const { root, runtime } = setup(t);
  const sid = runtime.createChatSession({ title: 's1' }).id;
  const other = runtime.createChatSession({ title: 's2' }).id;
  const longSingleLine = 'X'.repeat(300 * 1024);
  const mine = await upload(runtime, sid, 'singleline.json', longSingleLine);
  const foreign = await upload(runtime, other, 'secret.txt', 'foreign-secret-token');
  runtime.sendUserMessage(sid, 'open', { attachmentIds: [mine.id] });
  runtime.sendUserMessage(other, 'open', { attachmentIds: [foreign.id] });

  const builtin = createBuiltinTools({ chatAttachmentStore: runtime.store });
  const byName = Object.fromEntries(builtin.map((tool) => [tool.name, tool]));
  const context = ctx(runtime, root, sid);

  // Physical path under stateDir inside repoRoot: cross-session read & all writes blocked
  const foreignRel = foreign.localRelPath;
  const ownRel = mine.localRelPath;
  const crossRead = await byName.read_file.execute(context, { path: foreignRel });
  assert.equal(crossRead.ok, false);
  const ownWrite = await byName.write_file.execute(context, { path: ownRel, content: 'tampered' });
  assert.equal(ownWrite.ok, false);
  const ownEdit = await byName.edit_file.execute(context, { path: ownRel, oldText: 'XXX', newText: 'YYY' });
  assert.equal(ownEdit.ok, false);

  // Giant single-line @attachments read stays bounded at ~128KB
  const boundedRead = await byName.read_file.execute(context, { path: `@attachments/${mine.id}/original` });
  assert.equal(boundedRead.ok, true, boundedRead.content);
  assert.ok(boundedRead.content.length < 150 * 1024);
  assert.match(boundedRead.content, /more below/);

  // Navigation card carries untrusted-content boundary fencing
  const card = buildAttachmentCard({ store: runtime.store, sessionId: sid });
  assert.ok(card && card.includes('source=attachment label=session-attachments-card'));
});

test('OS 沙箱实测：本会话附件只读，其他会话不可读写 [AC:unlimited-file-multiturn-extract#AC-6]', async (t) => {
  const manager = new SandboxManager('os');
  if (manager.activeTier < 1) return t.skip('no OS sandbox on this host');
  const root = mkdtempSync(join(tmpdir(), 'attachment-sandbox-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const sid of ['mine', 'theirs']) {
    mkdirSync(join(root, 'attachments', sid, 'att_1'), { recursive: true });
    writeFileSync(join(root, 'attachments', sid, 'att_1', 'original.txt'), `${sid}-data`);
  }
  const run = (command) =>
    withAttachmentIsolation(root, () => manager.execute(command, root, { workspace: root, sessionId: 'mine', timeoutMs: 10_000 }));
  const own = await run(`cat '${join(root, 'attachments/mine/att_1/original.txt')}'`);
  assert.equal(own.stdout.trim(), 'mine-data', own.stderr);
  const foreign = await run(`cat '${join(root, 'attachments/theirs/att_1/original.txt')}'`);
  assert.notEqual(foreign.code, 0);
  assert.ok(!foreign.stdout.includes('theirs-data'));
  const tamper = await run(`echo x >> '${join(root, 'attachments/mine/att_1/original.txt')}'`);
  assert.notEqual(tamper.code, 0);
  const forge = await run(`echo x > '${join(root, 'attachments/theirs/att_1/original.txt')}'`);
  assert.notEqual(forge.code, 0);
  assert.equal((await run(`echo ok > '${join(root, 'scratch.txt')}'`)).code, 0, '工作区其余部分仍可写');
});
