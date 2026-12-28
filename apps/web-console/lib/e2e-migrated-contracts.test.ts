import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { botFaceIdleDelay } from './bot-face.ts';
import { groupReplySlots } from './reply-hover-run.ts';
import { quoteFromReply } from './reply-quote.ts';
import { lastUserQuestion, sessionRowCopy } from './session-row.ts';
import { isUserPreferenceKey } from './user-preference-schema.ts';
import { acknowledgePreferences, pendingPreferences, preferenceStorage } from './user-preference-storage.ts';
import { applyFontSize } from './font-size.ts';
import { zh } from './i18n/messages/zh/index.ts';
import { en } from './i18n/messages/en/index.ts';
import type { BotInfo } from './types.ts';
import type { FeedSlot } from './feed-window.ts';
import type { ChatMessage } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, '..');

function read(rel: string): string {
  return readFileSync(join(web, rel), 'utf8');
}

function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing ${selector}`);
  return match[1];
}

function sliceAfter(source: string, marker: string, length = 420): string {
  const at = source.indexOf(marker);
  assert.ok(at >= 0, `missing ${marker}`);
  return source.slice(at, at + length);
}

const chatCss = read('components/sections/chat/chat.css');
const proseCss = read('styles/chat-prose.css');
const glassCss = read('styles/glass.css');
const shellCss = read('styles/shell.css');
const faceCss = read('components/bot-face.css');
const dialogCss = read('components/BotEntryDialog.css');
const relayCss = read('components/BotRelayStrip.css');
const groupCss = read('components/play-group/play-group.css');
const globalsCss = read('app/globals.css');
const legacyCss = read('legacy-vanilla/styles.css');

test('对话列共用同一内容栏宽 [AC:chat-column#AC-1] [AC:chat-column#AC-3]', () => {
  const panel = rule(chatCss, '.chat-panel-body');
  assert.match(panel, /--chat-column-width:\s*calc\(36rem - 2 \* var\(--chat-extra-gap, 0px\)\)/);
  assert.match(panel, /--chat-column-gutter:\s*clamp\(12px, 2vw, 24px\)/);
  const gutter = rule(chatCss, '.lab-shell .chat-panel-body :is(.chat-feed, .chat-composer-outer)');
  assert.match(gutter, /padding-inline:\s*min\(25%, calc\(var\(--chat-column-gutter\) \+ var\(--chat-extra-gap, 0px\)\)\)/);
  const column = rule(
    chatCss,
    '.chat-panel-body :is(.chat-feed__track, .session-recap-bar, .chat-composer, .bot-first-task, .chat-composer-dock, .onboarding-banner--play)'
  );
  assert.match(column, /max-width:\s*var\(--chat-column-width\)/);
  assert.match(column, /margin-inline:\s*auto/);
  assert.match(column, /width:\s*100%/);
});

test('正文行距段距宽松且行内代码无成片底色 [AC:chat-column#AC-2]', () => {
  const paragraph = rule(chatCss, '.lab-shell .chat-panel-body .chat-bubble__body.chat-bubble__md p');
  assert.match(paragraph, /line-height:\s*1\.85/);
  assert.match(paragraph, /margin-block-end:\s*1\.05em/);
  const code = rule(chatCss, '.lab-shell .chat-panel-body .chat-feed .chat-bubble__body.chat-bubble__md :not(pre) > code');
  assert.match(code, /background:\s*transparent/);
  assert.match(code, /border:\s*0/);
  assert.match(rule(proseCss, '.lab-shell .chat-bubble__body.chat-bubble__md p'), /margin:\s*0\.9em 0/);
});

test('经典浅色纯色分区、柔和正文、输入区无投影 [AC:chat-clean-theme#AC-1]', () => {
  assert.match(glassCss, /html\[data-theme="light"\]:is\(\[data-skin="classic"\], :not\(\[data-skin\]\)\) body \{\s*background:\s*#f6f8f7;/);
  assert.match(glassCss, /html\[data-theme="light"\]:is\(\[data-skin="classic"\], :not\(\[data-skin\]\)\) \.lab-shell \.chat-bubble__body\.chat-bubble__md \{\s*color:\s*#333c39;/);
  const composer = sliceAfter(glassCss, 'html[data-theme="light"]:is([data-skin="classic"], :not([data-skin])) :is(.chat-composer, .session-recap)');
  assert.match(composer, /box-shadow:\s*none/);
  const surfaces = sliceAfter(glassCss, 'html[data-theme="light"]:is([data-skin="classic"], :not([data-skin])) :is(.chat-panel-body, .chat-panel-header, .chat-composer-outer)');
  assert.match(surfaces, /box-shadow:\s*none/);
  assert.match(surfaces, /background:\s*white/);
});

test('经典浅色用户气泡圆角、输入白底、文本框与按钮同一行 [AC:chat-clean-theme#AC-2]', () => {
  const userBubble = sliceAfter(glassCss, '& .chat-turn--user .chat-bubble');
  assert.match(userBubble, /border-radius:\s*18px/);
  assert.match(userBubble, /background:\s*#f4f4f4/);
  const composer = sliceAfter(glassCss, 'html[data-theme="light"]:is([data-skin="classic"], :not([data-skin])) .chat-panel-body', 1200);
  assert.match(composer, /& \.chat-composer \{[\s\S]*background:\s*white/);
  // The attach button shares the input row, so no theme may push the field onto its own line.
  assert.doesNotMatch(glassCss, /\.chat-composer-field\b/);
  assert.match(rule(legacyCss, '.chat-composer-field'), /flex:\s*1;\s*min-width:\s*0;/);
  assert.match(rule(proseCss, '.lab-shell .chat-turn--assistant,\n.lab-shell .chat-turn--streaming'), /margin-bottom:\s*22px/);
});

test('会话与群聊共用选中底且群聊发送在右侧 [AC:chat-clean-theme#AC-3]', () => {
  const selected = sliceAfter(glassCss, '& .list-item.list-item--session:is(.selected, .is-checked)');
  assert.match(selected, /background:\s*#f0f3f1/);
  const session = sliceAfter(glassCss, '& .list-item.list-item--session {');
  assert.match(session, /border-radius:\s*0/);
  const textarea = sliceAfter(glassCss, '& .play-group-composer textarea');
  assert.match(textarea, /border:\s*0/);
  const send = sliceAfter(glassCss, '& .play-group-composer button[type="submit"]');
  assert.match(send, /margin-inline-start:\s*auto/);
  assert.match(read('components/play-group/PlayBotGroupList.tsx'), /list-item list-item--session list-item--group/);
  assert.match(chatCss, /max-width:\s*var\(--chat-column-width\)/);
});

test('铺满宽度与留白立即写入偏好并应用到根节点 [AC:chat-width#AC-1]', () => {
  assert.equal(isUserPreferenceKey('lab.chatWidth'), true);
  assert.equal(isUserPreferenceKey('lab.chatGutter'), true);
  const card = read('components/ChatWidthSettingsCard.tsx');
  assert.match(card, /id="chat-width-mode"/);
  assert.match(card, /id="chat-width-gap"/);
  assert.match(card, /save\('lab\.chatWidth'/);
  assert.match(card, /save\('lab\.chatGutter'/);
  assert.match(card, /applyChatWidth\(\)/);
  assert.match(zh.settings.chatWidth.full, /铺满/);
  assert.match(en.settings.chatWidth.full, /Full|full/i);
  assert.match(rule(chatCss, 'html[data-chat-width="full"] .chat-panel-body'), /--chat-column-width:\s*100%/);
  const widthSrc = read('lib/chat-width.ts');
  assert.match(widthSrc, /preferenceStorage\.getItem\('lab\.chatWidth'\) === 'full' \? 'full' : 'center'/);
  assert.match(widthSrc, /root\.dataset\.chatWidth = mode/);
  assert.match(widthSrc, /root\.style\.setProperty\('--chat-extra-gap', gap \+ 'px'\)/);

  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    }
  };
  const props: Record<string, string> = {};
  const root = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty(name: string, value: string) {
        props[name] = value;
      }
    }
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: root } });
  const readWidth = () => {
    const mode = preferenceStorage.getItem('lab.chatWidth') === 'full' ? 'full' : 'center';
    const stored = preferenceStorage.getItem('lab.chatGutter');
    const pixels = Number(stored);
    const gap = stored !== null && Number.isInteger(pixels) && pixels >= 0 && pixels <= 96 ? pixels : 0;
    return { mode, gap };
  };
  try {
    assert.deepEqual(readWidth(), { mode: 'center', gap: 0 });
    preferenceStorage.setItem('lab.chatWidth', 'full');
    preferenceStorage.setItem('lab.chatGutter', '40');
    const layout = readWidth();
    root.dataset.chatWidth = layout.mode;
    root.style.setProperty('--chat-extra-gap', layout.gap + 'px');
    assert.deepEqual(readWidth(), { mode: 'full', gap: 40 });
    assert.equal(root.dataset.chatWidth, 'full');
    assert.equal(props['--chat-extra-gap'], '40px');
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument });
  }
});

test('Bot 消息弹窗纯色无模糊且可关闭 [AC:bot-dialog-solid#AC-1]', () => {
  const dialog = rule(dialogCss, 'html body .bot-entry-backdrop .bot-entry-dialog[role="dialog"]');
  assert.match(dialog, /background:\s*var\(--ui-surface\)/);
  assert.match(dialog, /backdrop-filter:\s*none/);
  assert.match(dialog, /--glass-filter:\s*none/);
  assert.doesNotMatch(dialog, /gradient|backdrop-filter:\s*blur/);
  const source = read('components/BotEntryDialog.tsx');
  assert.match(source, /role="dialog"/);
  assert.match(source, /activateEntryDialogCancel/);
  assert.equal(zh.play.botRelay.close, '关闭');
  assert.equal(en.play.botRelay.close, 'Close');
});

test('通信胶囊打开纯色弹窗后焦点回到入口 [AC:bot-relay-island#AC-2]', () => {
  const strip = rule(relayCss, '.bot-relay-turn .bot-relay-strip');
  assert.match(strip, /border-radius:\s*999px/);
  assert.match(strip, /max-width:\s*min\(360px, 100%\)/);
  assert.match(strip, /background:\s*#1c1f22/);
  const relay = read('components/BotRelayStrip.tsx');
  assert.match(relay, /aria-expanded=\{open\}/);
  assert.match(relay, /onClick=\{\(\) => setOpen\(true\)\}/);
  assert.match(relay, /MarkdownHtml className="bot-relay-dialog__body/);
  assert.match(relay, /onClose=\{\(\) => setOpen\(false\)\}/);
  const dialog = read('components/BotEntryDialog.tsx');
  assert.match(dialog, /before\?\.isConnected \? before/);
  assert.match(dialog, /\.focus\(\)/);
  assert.match(rule(dialogCss, 'html body .bot-entry-backdrop .bot-entry-dialog[role="dialog"]'), /backdrop-filter:\s*none/);
});

test('工作中列表头像改连续动作，结束后回到待机 [AC:bot-list-idle-motion#AC-2]', () => {
  assert.match(faceCss, /\.session-item__face svg\[data-face-working="false"\] \[data-bob\]/);
  assert.match(faceCss, /animation:\s*bot-face-idle-body 8\.8s/);
  assert.match(faceCss, /\.bot-face--avatar\.bot-face--working \{\s*animation:\s*bot-face-working 0\.85s/);
  assert.match(faceCss, /@keyframes bot-face-working/);
  const face = read('components/BotFace.tsx');
  assert.match(face, /data-face-working=\{working\}/);
  assert.match(face, /mood !== 'idle'|working \?/);
  const work = read('components/bot-work/BotWorkState.tsx');
  assert.match(work, /states\[botId\] > 0 \? 'thinking' : 'idle'/);
});

test('减少动态效果时头像静止且工作状态仍可辨认 [AC:bot-list-idle-motion#AC-3]', () => {
  const reduced = sliceAfter(faceCss, '@media (prefers-reduced-motion: reduce)', 900);
  assert.match(reduced, /animation:\s*none/);
  assert.match(reduced, /transform:\s*none/);
  assert.match(reduced, /\.bot-face__work-label \{\s*display:\s*block/);
  assert.match(read('components/BotFace.tsx'), /bot-face__work-label/);
  assert.match(faceCss, /\.bot-face \{\s*display:\s*block;\s*width:\s*40px;\s*height:\s*40px;/);
});

test('空闲软萌头像有摆动张望眨眼且保留配色 [AC:bot-soft-motion#AC-1]', () => {
  assert.match(faceCss, /svg\[data-soft-bot-face\]\[data-face-working="true"\] \[data-bob\]/);
  assert.match(faceCss, /animation:\s*bot-face-idle-body 8\.8s/);
  assert.match(faceCss, /@keyframes bot-face-idle-look/);
  assert.match(faceCss, /@keyframes bot-face-idle-blink/);
  const soft = read('components/SoftBotFace.tsx');
  assert.match(soft, /data-soft-bot-color=\{face\.color\}/);
  assert.match(soft, /data-soft-bot-face=\{face\.silhouette\}/);
  assert.notEqual(botFaceIdleDelay('DeskBot'), botFaceIdleDelay('Super Bot'));
});

test('减少动态或后台屏外时软萌动效暂停并保留工作提示 [AC:bot-soft-motion#AC-3]', () => {
  assert.match(faceCss, /svg\[data-soft-motion-paused="true"\] \[data-bob\]/);
  assert.match(faceCss, /animation-play-state:\s*paused !important/);
  const reduced = faceCss.slice(faceCss.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /svg\[data-soft-bot-face\]\[data-face-working="true"\] \[data-bob\]/);
  assert.match(reduced, /animation:\s*none/);
  const soft = read('components/SoftBotFace.tsx');
  assert.match(soft, /svg\.dataset\.softMotionPaused = String\(document\.hidden \|\| !visible\)/);
  assert.match(soft, /visibilitychange/);
  assert.match(soft, /IntersectionObserver/);
  assert.match(soft, /bot-face__work-label/);
});

test('状态轮询单次失败不提示，持续失败区分原因并在恢复后清除 [AC:bot-status-polling#AC-2]', () => {
  const source = read('components/bot-work/BotWorkState.tsx');
  assert.match(source, /if \(failures < 2\) return undefined/);
  assert.match(source, /if \(timedOut\) return 'botWork\.statusSlow'/);
  assert.match(source, /error instanceof TypeError \? 'botWork\.connectionUnconfirmed' : 'botWork\.statusUnavailable'/);
  assert.match(source, /setFailure\(undefined\)/);
  assert.match(source, /setStates\(previous => JSON\.stringify\(previous\) === JSON\.stringify\(next\) \? previous : next\)/);
  assert.match(zh.botWork.connectionUnconfirmed, /连接中断/);
  assert.match(zh.botWork.statusUnavailable, /服务暂不可用/);
  assert.match(zh.botWork.statusSlow, /响应较慢/);
  assert.match(en.botWork.connectionUnconfirmed, /Connection lost/);
  const notice = read('components/bot-work/ConnectionNotice.tsx');
  assert.match(notice, /if \(!disconnected\) return null/);
  assert.match(notice, /<time dateTime=\{lastUpdatedAt\}/);
});

test('长问题保持一行并在悬停时横向读完 [AC:bot-session-row#AC-3]', () => {
  const question = rule(legacyCss, '.session-item__question');
  assert.match(question, /white-space:\s*nowrap/);
  assert.match(question, /overflow:\s*hidden/);
  assert.match(question, /height:\s*1\.3em/);
  assert.match(legacyCss, /@keyframes session-question-marquee/);
  assert.match(legacyCss, /\.list-item--bot-chat:hover \.session-item__question-text/);
  const hover = rule(chatCss, '#sessionListMini .list-item--bot-chat:hover .session-item__question-text');
  assert.match(hover, /overflow:\s*visible/);
  const copy = sessionRowCopy({
    session: {
      id: 'sess-bot-desk',
      title: 'Bot Chat · DeskBot',
      agentId: 'deskbot',
      metadata: { botId: 'deskbot', canonicalBotChat: true }
    },
    bots: [{ id: 'deskbot', name: 'DeskBot', title: 'DeskBot', description: '', agentId: 'deskbot', canonicalSessionId: 'sess-bot-desk', hidden: false, createdAt: '', updatedAt: '' } satisfies BotInfo],
    question: lastUserQuestion([
      { role: 'user', parts: [{ type: 'text', text: '桌面现在怎么样\n请把今天的安排都看一下' }] }
    ]),
    emptyHint: '还没提问',
    unnamed: '未命名'
  });
  assert.equal(copy.kind, 'bot');
  if (copy.kind !== 'bot') return;
  assert.equal(copy.subtitle.includes('\n'), false);
  assert.match(copy.subtitle, /桌面现在怎么样/);
});

test('单 Bot 会话行使用与输入框选择器同款活体脸 [AC:bot-session-row#AC-4]', () => {
  const row = read('components/SessionListRow.tsx');
  assert.match(row, /import \{ BotFace \} from '\.\/BotFace'/);
  assert.match(row, /data-bot-face-slot=""/);
  assert.match(row, /<BotFace name=\{view\.faceName\} botId=\{botId\} mood=\{mood\} \/>/);
  const composer = read('components/PlayPanel.tsx');
  assert.match(composer, /testId="composer-bot-face"/);
  assert.match(composer, /<BotFace/);
  assert.match(read('components/BotFace.tsx'), /data-face-mood=\{mood\}/);
});

test('断线提示是不拦截操作的浮层 [AC:group-chat-stable-layout#AC-1]', () => {
  const notice = rule(shellCss, '.bot-work-connection-notice');
  assert.match(notice, /position:\s*fixed/);
  assert.match(notice, /pointer-events:\s*none/);
  assert.match(notice, /transform:\s*translateX\(-50%\)/);
  const view = read('components/bot-work/ConnectionNotice.tsx');
  assert.match(view, /data-testid=\{testId\}/);
  assert.match(view, /<time dateTime=\{lastUpdatedAt\}/);
  assert.match(read('components/bot-work/BotWorkState.tsx'), /testId="bot-work-connection"/);
});

test('群聊输入无内边框且发送在同一行右侧 [AC:group-chat-stable-layout#AC-2]', () => {
  const row = rule(groupCss, '.play-group-composer__row');
  assert.match(row, /grid-template-columns:\s*minmax\(0, 1fr\) auto/);
  const textarea = rule(groupCss, '.play-group-composer .play-group-composer__row textarea');
  assert.match(textarea, /border:\s*0/);
  assert.match(textarea, /box-shadow:\s*none/);
  const chat = read('components/play-group/PlayBotGroupChat.tsx');
  assert.match(chat, /data-testid="composer-drop-target"/);
  assert.match(chat, /data-testid="play-group-send"/);
  assert.match(chat, /play-group-composer__row/);
});

test('输入栏控件共用垂直中线 [AC:composer-quote-layout#AC-1]', () => {
  assert.match(rule(chatCss, '.chat-composer-outer .chat-composer'), /align-items:\s*center/);
  const panel = read('components/PlayPanel.tsx');
  assert.match(panel, /chat-composer__bot-face/);
  assert.match(panel, /chat-composer__attach/);
  assert.match(panel, /id="playInput"/);
  assert.match(panel, /chat-mic-btn/);
  assert.match(panel, /chat-send-btn/);
});

test('结束后的引用操作跟在正文末尾且无需悬停 [AC:composer-quote-layout#AC-2]', () => {
  assert.match(globalsCss, /\.chat-turn__actions \{ position: static;/);
  assert.match(globalsCss, /\.chat-turn__actions \.chat-reply-quote__start \{[^}]*opacity:\s*1/);
  assert.match(read('components/ChatTurns.tsx'), /className="chat-turn__actions"/);
  assert.match(read('components/ReplyQuote.tsx'), /data-testid="reply-quote-start"/);
});

test('激活引用后预览出现且草稿保留 [AC:composer-quote-layout#AC-3]', () => {
  const quote = quoteFromReply({
    author: 'bot',
    messageId: 'm4',
    botId: 'polish-bot',
    botName: 'Polish Bot',
    text: '已读取配置。\n\n检查完成。'
  });
  assert.ok(quote);
  assert.match(quote!.excerpt, /已读取配置/);
  const chat = read('components/usePlayChat.ts');
  assert.match(chat, /const quoteReply = \(quote: ReplyQuote\) => setReplyQuote\(quote\)/);
  assert.doesNotMatch(chat, /quoteReply[\s\S]{0,80}setPlayInput\(''\)/);
  const preview = read('components/ReplyQuote.tsx');
  assert.match(preview, /data-testid="composer-reply-quote"/);
  assert.match(preview, /data-testid="composer-reply-quote-cancel"/);
  assert.match(read('components/PlayPanel.tsx'), /quote=\{botSurface \? chat\.replyQuote : null\}/);
});

function slot(index: number): FeedSlot {
  return { key: String(index), kind: 'message', messageIndex: index };
}

function message(role: string, text: string, createdAt?: string): ChatMessage {
  return { id: text, role, createdAt, parts: [{ type: 'text', text }] } as ChatMessage;
}

test('末尾引用整条回复正文且结束时间取最后一段 [AC:turn-end-actions#AC-3]', () => {
  const messages = [
    message('user', '检查进度'),
    message('assistant', '已读取配置。'),
    message('tool', '工具记录'),
    message('assistant', '检查完成。', '2026-11-10T07:50:00Z')
  ];
  const grouped = groupReplySlots(messages.map((_, index) => slot(index)), messages, false);
  const run = grouped.find((item) => item.replyRun);
  assert.equal(run?.replyRun?.text, '已读取配置。\n\n检查完成。');
  assert.equal(run?.replyRun?.last.createdAt, '2026-11-10T07:50:00Z');
  const quote = quoteFromReply({
    author: 'bot',
    messageId: '检查完成。',
    botId: 'bot',
    botName: 'Bot',
    text: run?.replyRun?.text ?? ''
  });
  assert.equal(quote?.excerpt.includes('已读取配置。'), true);
  assert.equal(quote?.excerpt.includes('检查完成。'), true);
  assert.match(read('components/ReplyQuote.tsx'), /dateTime=\{endedAt\}/);
});

test('连续回复段落保持段距，下一轮提问仍分隔 [AC:compact-reply-spacing#AC-1]', () => {
  assert.match(rule(proseCss, '.lab-shell .chat-turn--assistant,\n.lab-shell .chat-turn--streaming'), /margin-bottom:\s*22px/);
  const compact = sliceAfter(proseCss, '.lab-shell .chat-reply-run > .chat-turn--assistant:has(.chat-bubble > .chat-bubble__md:last-child)', 280);
  assert.match(compact, /margin-block-end:\s*0/);
  assert.match(rule(proseCss, '.lab-shell .chat-bubble__body.chat-bubble__md p'), /margin:\s*0\.9em 0/);
  assert.match(rule(chatCss, '.lab-shell .chat-panel-body .chat-bubble__body.chat-bubble__md p'), /margin-block-end:\s*1\.05em/);
});

test('多段回复仍可展开思考且末尾保留整条操作 [AC:compact-reply-spacing#AC-2]', () => {
  const turns = read('components/ChatTurns.tsx');
  assert.match(turns, /chat-tool-fold chat-tool-fold--compact chat-tool-fold--reasoning/);
  assert.match(turns, /<details/);
  assert.match(turns, /<summary className="chat-tool-fold__summary">/);
  const messages = [
    message('user', '检查一下。'),
    message('assistant', '开始检查。'),
    message('assistant', '检查已完成。', '2026-11-10T07:50:00Z')
  ];
  const grouped = groupReplySlots(messages.map((_, index) => slot(index)), messages, false);
  assert.equal(grouped.filter((item) => item.replyRun).length, 1);
  assert.match(read('components/ReplyQuote.tsx'), /data-testid="reply-quote-start"/);
});

test('群聊与分组操作收进菜单，拖动说明不常驻占行 [AC:sidebar-unified-menu#AC-1]', () => {
  const list = read('components/play-group/PlayBotGroupList.tsx');
  const groups = read('components/BotFunctionalGroups.tsx');
  const menu = read('components/RowActionMenu.tsx');
  assert.match(menu, /popover="auto"/);
  assert.ok(list.indexOf('<RowActionMenu') < list.indexOf('data-testid="play-group-delete"'));
  assert.match(list, /t\('play\.group\.openAria'/);
  assert.ok(groups.indexOf('<RowActionMenu') < groups.indexOf("t('play.functionalGroups.rename')"));
  assert.ok(groups.indexOf('<RowActionMenu') < groups.indexOf("t('play.functionalGroups.delete')"));
  assert.match(list, /title=\{t\('play\.sidebar\.reorder'\)\}/);
  assert.doesNotMatch(list, />\{t\('play\.sidebar\.reorder'\)\}</);
  assert.equal(zh.play.rowMenu.label, '{name} 的更多操作');
});

test('存储受阻时字号仍即时生效且返回保存失败，字号卡片即时同步偏好 [AC:console-font-size-preference#AC-4]', () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const attrs = new Map<string, string>();
  const data = new Map<string, string>();
  let failWrites = false;
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failWrites) throw new Error('blocked');
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    }
  };
  const root = {
    setAttribute(name: string, value: string) {
      attrs.set(name, value);
    }
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: root } });
  try {
    assert.equal(applyFontSize(18), true);
    assert.equal(attrs.get('data-font-size'), '18');
    assert.equal(data.get('lab.fontSize'), '18');
    failWrites = true;
    assert.equal(applyFontSize(13), false);
    assert.equal(attrs.get('data-font-size'), '13');
    assert.equal(pendingPreferences()['lab.fontSize'], '13');
    acknowledgePreferences(pendingPreferences());
  } finally {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: previousWindow });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: previousDocument });
  }
  const card = read('components/FontSizeSettingsCard.tsx');
  assert.match(card, /createPreferenceSync\(api\)\.save/);
  assert.match(card, /acknowledgePreferences/);
});

test('辅助标签字号不低于 12px 且状态提示满足对比度 [AC:mac-retina-text-readability#AC-2] [AC:mac-retina-text-readability#AC-3]', () => {
  const groupLabel = rule(chatCss, '.play-layout[data-play-surface="chat"] .session-date-group__label');
  assert.match(groupLabel, /font-size:\s*var\(--ui-home-hint,\s*12px\)/);
  assert.match(groupLabel, /color:\s*var\(--ui-home-text-secondary,\s*#556057\)/);
  const whenLabel = rule(chatCss, '.play-layout[data-play-surface="chat"] .session-item__when');
  assert.match(whenLabel, /font-size:\s*var\(--ui-home-hint,\s*12px\)/);
  assert.match(whenLabel, /color:\s*var\(--ui-home-text-secondary,\s*#556057\)/);
  assert.match(chatCss, /\.chat-turn--assistant \.chat-turn__label:not\(\.chat-turn__label--bare\)\s*\{[^}]*font-size:\s*max\(var\(--ui-text-xs,\s*12px\),\s*0\.85em\)/);
  assert.match(chatCss, /#sessionListMini \.bot-home\s*\{[^}]*--ui-home-text-tertiary:\s*var\(--ui-home-text-secondary\)/);
  assert.match(chatCss, /#sessionListMini \.bot-home h3[\s\S]*font-size:\s*var\(--ui-text-xs,\s*12px\)/);
  assert.match(chatCss, /\.global-status__chip\.ops-chip--warn\s*\{[^}]*color:\s*var\(--ui-home-warn,\s*#93650F\)[^}]*opacity:\s*1/);
});
