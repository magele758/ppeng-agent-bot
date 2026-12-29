import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LITE_FULL_CONSOLE_LINKS, type LiteWorkspaceController } from '../../lib/lite/types.ts';
import type { ModelProvidersResponse, ModelRef } from '../../lib/model-providers.ts';
import type { ApprovalItem, BotInfo, ChatMessage, SessionSummary } from '../../lib/types.ts';
import { createTsxModuleLoader } from '../../test-utils/tsx-module-loader.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '../..');

function moduleLoader(reactModule: object = React) {
  const loader = createTsxModuleLoader({
    webRoot,
    react: reactModule,
    stub: (id) => (id === '@/components/a2ui/A2uiSurface' ? { A2uiSurface: () => null } : undefined),
  });
  return (file: string) => loader.load(file);
}

type Effect = () => (() => void) | void;
type Deps = readonly unknown[] | undefined;

function sameDeps(left: Deps, right: Deps) {
  return left && right && left.length === right.length && left.every((value, i) => Object.is(value, right[i]));
}

function hookHarness() {
  let cursor = 0;
  const slots: unknown[] = [];
  const pending: Array<() => void> = [];
  const cleanups = new Map<number, () => void>();
  function memo<T>(make: () => T, deps?: Deps): T {
    const at = cursor++;
    const cached = slots[at] as { value: T; deps: Deps } | undefined;
    if (cached && sameDeps(cached.deps, deps)) return cached.value;
    const value = make();
    slots[at] = { value, deps };
    return value;
  }
  const react = {
    ...React,
    useRef<T>(current: T) {
      const at = cursor++;
      slots[at] ??= { current };
      return slots[at];
    },
    useState<T>(initial: T | (() => T)) {
      const at = cursor++;
      if (!Object.hasOwn(slots, at)) slots[at] = typeof initial === 'function' ? (initial as () => T)() : initial;
      return [slots[at], (next: T | ((value: T) => T)) => {
        slots[at] = typeof next === 'function' ? (next as (value: T) => T)(slots[at] as T) : next;
      }];
    },
    useEffect(effect: Effect, deps?: Deps) {
      const at = cursor++;
      if (sameDeps(slots[at] as Deps, deps)) return;
      slots[at] = deps;
      pending.push(() => {
        cleanups.get(at)?.();
        cleanups.delete(at);
        const cleanup = effect();
        if (cleanup) cleanups.set(at, cleanup);
      });
    },
    useCallback: (callback: unknown, deps: Deps) => memo(() => callback, deps),
    useMemo: memo,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
  return {
    react: { ...react, useLayoutEffect: react.useEffect },
    render<T>(hook: () => T) {
      cursor = 0;
      const result = hook();
      for (const run of pending.splice(0)) run();
      return result;
    },
    cleanup() {
      for (const cleanup of cleanups.values()) cleanup();
    },
  };
}

function installBrowser() {
  const values = new Map<string, string>();
  const browser = Object.assign(new EventTarget(), {
    matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
  });
  const attributes = new Map<string, string>();
  const document = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    documentElement: {
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attributes.set(name, value); },
      dataset: {},
    },
  });
  const globals = Object.entries({ window: browser, document });
  const previous = globals.map(([name]) => Object.getOwnPropertyDescriptor(globalThis, name));
  for (const [name, value] of globals) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  return () => {
    globals.forEach(([name], index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  };
}

function useController(t: TestContext, respond: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const hooks = hookHarness();
  const load = moduleLoader(hooks.react);
  const { useLiteWorkspace } = load(join(here, 'use-lite-workspace.ts')) as {
    useLiteWorkspace: () => LiteWorkspaceController;
  };
  const restoreBrowser = installBrowser();
  const calls: Array<[string, string, string | null]> = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    calls.push([init?.method ?? 'GET', path, typeof init?.body === 'string' ? init.body : null]);
    return respond(path, init);
  });
  t.after(() => {
    try { hooks.cleanup(); }
    finally { restoreBrowser(); }
  });
  return { render: () => hooks.render(useLiteWorkspace), unmount: () => hooks.cleanup(), calls };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function session(id: string, metadata?: Record<string, unknown>): SessionSummary {
  return { id, title: `Chat ${id}`, mode: 'chat', status: 'idle', agentId: 'general', metadata };
}

function row(id: string, seq: number, text: string, role: ChatMessage['role'] = 'assistant') {
  return { id, seq, role, parts: [{ type: 'text', text }] } satisfies ChatMessage & { id: string; seq: number };
}

function detail(id: string, text: string) {
  return Response.json({ session: session(id), messages: [row(`${id}-1`, 1, text)], hasMore: false, nextCursor: null });
}

function transcriptText(view: LiteWorkspaceController): string[] {
  return view.messages.flatMap(({ parts }) => parts.flatMap((part) => part.type === 'text' ? [part.text] : []));
}

function bot(id: string): BotInfo {
  return {
    id, name: `Bot ${id}`, title: '', description: '', agentId: id, canonicalSessionId: `bot-${id}`,
    hidden: false, createdAt: '2026-12-16T00:00:00Z', updatedAt: '2026-12-16T00:00:00Z',
  };
}

function approval(id: string, sessionId: string): ApprovalItem {
  return { id, sessionId, status: 'pending', toolName: 'bash', reason: 'Confirm execution', args: {}, createdAt: '2026-12-16T00:00:00Z' };
}

const sharedRef = { providerId: 'lab', modelId: 'configured-model' };
const alternateRef = { providerId: 'lab', modelId: 'alternate-model' };
const catalog: ModelProvidersResponse = {
  catalog: {
    providers: [{
      id: 'lab', name: 'Lab', kind: 'openai-compatible', source: 'ui', baseUrl: 'https://models.example',
      hasApiKey: true, apiKeyMasked: '***', useJsonMode: false, createdAt: '', updatedAt: '',
      models: [sharedRef, alternateRef].map(({ modelId }) => ({ id: modelId, enabled: true })),
    }],
    defaultRef: sharedRef,
    updatedAt: '',
  },
  options: [],
  effective: { defaultRef: sharedRef, source: 'ui' },
  persisted: true,
};

function backend({
  onRequest,
  approvals = () => [],
}: {
  onRequest: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;
  approvals?: () => ApprovalItem[];
}) {
  return (path: string, init?: RequestInit) => {
    const url = new URL(path, 'https://lab.example');
    const result = onRequest(url, init);
    if (result) return result;
    switch (url.pathname) {
      case '/api/sessions': return Response.json({ sessions: [session('a'), session('b')] });
      case '/api/bots': return Response.json({ bots: [bot('writer')] });
      case '/api/model-providers': return Response.json(catalog);
      case '/api/approvals': return Response.json({ approvals: approvals() });
      case '/api/sessions/a': return detail('a', 'Persisted from A');
      case '/api/sessions/b': return detail('b', 'Persisted from B');
      default: return Response.json({ error: 'unexpected endpoint' }, { status: 404 });
    }
  };
}

function streamResponse(frames: BodyInit) {
  return new Response(frames, { headers: { 'Content-Type': 'text/event-stream' } });
}

test('Lite assembles a two-pane workspace and links both console entry points [AC:lite-minimal-console#AC-1]', () => {
  const load = moduleLoader();
  const { LiteWorkspace } = load(join(here, 'LiteWorkspace.tsx')) as {
    LiteWorkspace: React.ComponentType;
  };
  const rendered = renderToStaticMarkup(React.createElement(LiteWorkspace));
  assert.match(rendered, /class="lite-root(?:\s[^"]*)?"/);
  assert.match(rendered, /<aside id="lite-sidebar"/);
  assert.match(rendered, /class="lite-main"/);
  assert.match(rendered, /class="lite-header"/);
  assert.match(rendered, /class="lite-welcome"/);
  assert.match(rendered, /<textarea[^>]+class="lite-composer__textarea"/);
  assert.match(rendered, /<a\b(?=[^>]*\sclass="lite-console-switch")(?=[^>]*\shref="\/full")[^>]*>/);
  assert.equal(LITE_FULL_CONSOLE_LINKS.home, '/full');
  assert.equal(LITE_FULL_CONSOLE_LINKS.lite, '/');
  assert.match(readFileSync(join(webRoot, 'app/lite/page.tsx'), 'utf8'), /import ['"][^'"]*styles\/lite\.css['"]/);
  const railSource = readFileSync(join(webRoot, 'components/shell/Rail.tsx'), 'utf8');
  assert.match(railSource, /data-testid=["']switch-to-lite["']/);
  assert.match(railSource, /LITE_FULL_CONSOLE_LINKS\.lite/);
});

test('Lite discovers Lab sessions, Bots and models and writes session model to the shared API [AC:lite-minimal-console#AC-3]', async (t) => {
  let savedModel: ModelRef | undefined;
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname !== '/api/sessions/a' || init?.method !== 'PATCH') return;
      savedModel = (JSON.parse(String(init.body)) as { modelRef: ModelRef }).modelRef;
      return Response.json({ session: session('a', { modelRef: savedModel }) });
    },
  }));
  render();
  await setImmediate();
  let view = render();
  assert.deepEqual(view.sessions.map(({ id }) => id).sort(), ['a', 'b']);
  assert.deepEqual(view.bots.map(({ id }) => id), ['writer']);
  assert.deepEqual(view.modelState.effectiveRef, sharedRef);
  for (const endpoint of ['/api/sessions?view=summary', '/api/bots', '/api/model-providers', '/api/approvals']) {
    assert.ok(calls.some(([method, path]) => method === 'GET' && path === endpoint), endpoint);
  }
  await view.selectSession('a');
  view = render();
  assert.equal(view.activeSession?.id, 'a');
  assert.deepEqual(transcriptText(view), ['Persisted from A']);
  await view.selectModel(alternateRef);
  assert.deepEqual(savedModel, alternateRef);
  assert.deepEqual(render().modelState.selectedRef, alternateRef);
});

test('Lite refreshes shared approvals and scopes them to the selected session [AC:lite-minimal-console#AC-5]', async (t) => {
  let approvals = [approval('own', 'a'), approval('foreign', 'b')];
  const { render, calls } = useController(t, backend({
    approvals: () => approvals,
    onRequest(url, init) {
      if (url.pathname !== '/api/approvals/own/approve' || init?.method !== 'POST') return;
      approvals = approvals.filter(({ id }) => id !== 'own');
      return Response.json({ ok: true });
    },
  }));
  render();
  await setImmediate();
  let view = render();
  await view.selectSession('a');
  view = render();
  assert.deepEqual(view.pendingApprovals.map(({ id }) => id), ['own']);
  const before = calls.length;
  await view.decideApproval('own', 'approve');
  assert.ok(calls.slice(before).some(([method, path]) => method === 'POST' && path === '/api/approvals/own/approve'));
  assert.ok(calls.slice(before).some(([method, path]) => method === 'GET' && path === '/api/approvals'));
  assert.ok(calls.slice(before).some(([method, path]) => method === 'GET' && path.startsWith('/api/sessions/a')));
  assert.deepEqual(render().pendingApprovals, []);
  await render().selectSession('b');
  assert.deepEqual(render().pendingApprovals.map(({ id }) => id), ['foreign']);
});

test('Late history and Bot open responses cannot replace the latest selection [AC:lite-minimal-console#AC-6]', async (t) => {
  const history = deferred<Response>();
  const opened = deferred<Response>();
  const { render } = useController(t, backend({
    onRequest(url) {
      if (url.pathname === '/api/sessions/a') return history.promise;
      if (url.pathname === '/api/bots/writer/open') return opened.promise;
    },
  }));
  render();
  await setImmediate();
  const selectA = render().selectSession('a');
  assert.equal(render().selectedSessionId, 'a');
  await render().selectSession('b');
  assert.deepEqual(transcriptText(render()), ['Persisted from B']);
  history.resolve(detail('a', 'Late history from A'));
  await selectA;
  assert.equal(render().selectedSessionId, 'b');
  assert.equal(render().loadedSessionId, 'b');
  assert.deepEqual(transcriptText(render()), ['Persisted from B']);
  const selectBot = render().openBot('writer');
  render().startNewChat();
  opened.resolve(Response.json({ bot: bot('writer'), session: session('bot-writer') }));
  await selectBot;
  assert.equal(render().selectedSessionId, null);
  assert.equal(render().activeBot, null);
  assert.deepEqual(render().messages, []);
});

test('Lite paints the optimistic turn before the network and hides late SSE after navigation [AC:lite-minimal-console#AC-4] [AC:lite-minimal-console#AC-6]', async (t) => {
  const upstream = deferred<Response>();
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') return upstream.promise;
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const sending = render().sendPrompt({ text: 'Draft for A', images: [] });
  const pending = render();
  assert.equal(pending.optimisticUser?.text, 'Draft for A');
  assert.equal(pending.liveStream.waiting, true);
  await setImmediate();
  assert.ok(calls.some(([method, path]) => method === 'POST' && path === '/api/sessions/a/stream'));
  await render().selectSession('b');
  assert.equal(render().optimisticUser, null);
  assert.equal(render().isBusy, false);
  upstream.resolve(streamResponse([
    'event: model\ndata: {"type":"text_delta","text":"Late stream for A"}\n\n',
    'event: result\ndata: {"sessionId":"a"}\n\n',
  ].join('')));
  await sending;
  const settled = render();
  assert.equal(settled.selectedSessionId, 'b');
  assert.equal(settled.optimisticUser, null);
  assert.deepEqual(settled.liveStream.segments, []);
  assert.deepEqual(transcriptText(settled), ['Persisted from B']);
  assert.ok(!calls.some(([method, path]) => method === 'POST' && path.endsWith('/cancel')));
});

test('Lite sends steer and explicit stop to the active shared session [AC:lite-minimal-console#AC-4]', async (t) => {
  const encoder = new TextEncoder();
  let finishStream!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: ready\ndata: {"sessionId":"a"}\n\n'));
      finishStream = () => {
        controller.enqueue(encoder.encode('event: result\ndata: {"sessionId":"a"}\n\n'));
        controller.close();
      };
    },
  });
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (init?.method !== 'POST') return;
      if (url.pathname === '/api/sessions/a/stream') return streamResponse(body);
      if (url.pathname === '/api/sessions/a/steer') return Response.json({ status: 'accepted' });
      if (url.pathname === '/api/sessions/a/cancel') {
        finishStream();
        return Response.json({ ok: true });
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const sending = render().sendPrompt({ text: 'First prompt', images: [] });
  await setImmediate();
  assert.equal(render().isBusy, true);
  await render().sendPrompt({ text: 'Add this detail', images: [] });
  await render().stopGeneration();
  await sending;
  const posts = calls.filter(([method]) => method === 'POST');
  assert.deepEqual(posts.map(([, path]) => path), [
    '/api/sessions/a/stream', '/api/sessions/a/steer', '/api/sessions/a/cancel',
  ]);
  assert.deepEqual(JSON.parse(posts[1][2] ?? '{}'), { text: 'Add this detail', imageAssetIds: [] });
  assert.equal(render().isBusy, false);
});

test('Lite paints the prompt immediately and waits for the selected session’s model save before sending [AC:lite-minimal-console#AC-3] [AC:lite-minimal-console#AC-4]', async (t) => {
  const patch = deferred<Response>();
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a' && init?.method === 'PATCH') return patch.promise;
      if (url.pathname === '/api/sessions/a/stream') {
        return streamResponse('event: result\ndata: {"sessionId":"a"}\n\n');
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const saving = render().selectModel(alternateRef);
  const sending = render().sendPrompt({ text: 'Use the selected model', images: [] });
  assert.equal(render().optimisticUser?.text, 'Use the selected model');
  await setImmediate();
  const writes = () => calls.filter(([method]) => method === 'POST' || method === 'PATCH');
  assert.deepEqual(writes().map(([method, path]) => [method, path]), [['PATCH', '/api/sessions/a']]);
  patch.resolve(Response.json({ session: session('a', { modelRef: alternateRef }) }));
  await Promise.all([saving, sending]);
  assert.deepEqual(writes().map(([method, path]) => [method, path]), [
    ['PATCH', '/api/sessions/a'], ['POST', '/api/sessions/a/stream'],
  ]);
  assert.equal(render().isBusy, false);
});

test('A new Lite chat uses its chosen model and uploads attachments to its own session before streaming [AC:lite-minimal-console#AC-3] [AC:lite-minimal-console#AC-4]', async (t) => {
  const upstream = deferred<Response>();
  let newest = 'Saved response';
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions' && init?.method === 'POST') {
        return Response.json({ session: session('new', { modelRef: alternateRef }) });
      }
      if (url.pathname === '/api/sessions/new/attachments/stream') {
        return Response.json({
          attachment: { id: 'att-photo', fileName: 'photo.png', kind: 'image', status: 'ready', imageAssetId: 'uploaded-photo' },
          imageAsset: { id: 'uploaded-photo' },
        });
      }
      if (url.pathname === '/api/sessions/new/stream') return upstream.promise;
      if (url.pathname === '/api/sessions/new') return detail('new', newest);
    },
  }));
  render();
  await setImmediate();
  const draft = render();
  assert.equal(draft.selectedSessionId, null);
  await draft.selectModel(alternateRef);
  const sending = render().sendPrompt({
    text: 'Describe the image',
    images: [{
      id: 'draft-photo', name: 'photo.png', mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,YWJj', dataBase64: 'YWJj', sizeBytes: 3,
    }],
  });
  assert.equal(render().optimisticUser?.imagePreviews[0]?.id, 'draft-photo');
  await setImmediate();
  assert.equal(render().selectedSessionId, 'new');
  assert.equal(render().optimisticUser?.sessionId, 'new');
  const posts = calls.filter(([method]) => method === 'POST');
  assert.deepEqual(posts.map(([, path]) => path), [
    '/api/sessions', '/api/sessions/new/attachments/stream', '/api/sessions/new/stream',
  ]);
  assert.deepEqual(JSON.parse(posts[0][2] ?? '{}').modelRef, alternateRef);
  assert.deepEqual(JSON.parse(posts[2][2] ?? '{}'), {
    message: 'Describe the image',
    imageAssetIds: ['uploaded-photo'],
    attachmentIds: ['att-photo'],
  });
  upstream.resolve(streamResponse('event: result\ndata: {"sessionId":"new"}\n\n'));
  await sending;
  assert.equal(render().optimisticUser, null);
  assert.deepEqual(transcriptText(render()), ['Saved response']);

  newest = 'Later response from the full Lab';
  document.dispatchEvent(new Event('visibilitychange'));
  await setImmediate();
  assert.deepEqual(transcriptText(render()), ['Later response from the full Lab']);
});

async function waitFor(ready: () => boolean) {
  for (let attempt = 0; attempt < 20 && !ready(); attempt += 1) await setImmediate();
  assert.equal(ready(), true);
}

test('A mid-turn model done does not close the Lite stream before result [AC:lite-minimal-console#AC-4]', async (t) => {
  const { render } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') {
        return streamResponse('event: model\ndata: {"type":"done","stopReason":"tool_use"}\n\n');
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  await render().sendPrompt({ text: 'Run the tool', images: [] });
  assert.equal(render().liveStream.error, 'error');
  assert.equal(render().liveStream.streaming, false);
});

test('Stop then leaving the session aborts the Lite HTTP stream [AC:lite-minimal-console#AC-4] [AC:lite-minimal-console#AC-6]', async (t) => {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let streamSignal: AbortSignal | undefined;
  let releaseCancel!: (value: Response) => void;
  const cancelHeld = new Promise<Response>((resolve) => { releaseCancel = resolve; });
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
      stream.enqueue(encoder.encode('event: ready\ndata: {"sessionId":"a"}\n\n'));
    },
  });
  const { render } = useController(t, backend({
    onRequest(url, init) {
      if (init?.method !== 'POST') return;
      if (url.pathname === '/api/sessions/a/stream') {
        streamSignal = init.signal ?? undefined;
        streamSignal?.addEventListener('abort', () => {
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
        });
        return streamResponse(body);
      }
      if (url.pathname === '/api/sessions/a/cancel') return cancelHeld;
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const sending = render().sendPrompt({ text: 'Keep going', images: [] });
  await setImmediate();
  const stopping = render().stopGeneration();
  await setImmediate();
  assert.equal(streamSignal?.aborted, false);
  await render().selectSession('b');
  assert.equal(streamSignal?.aborted, false);
  releaseCancel(Response.json({ ok: true }));
  await stopping;
  await sending;
  assert.equal(streamSignal?.aborted, true);
  assert.equal(render().selectedSessionId, 'b');
});

test('A prompt sent while settle is refreshing starts a new turn instead of failing inactive [AC:lite-minimal-console#AC-4]', async (t) => {
  let detailReads = 0;
  const settleDetail = deferred<Response>();
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a' && (init?.method ?? 'GET') === 'GET') {
        detailReads += 1;
        if (detailReads === 2) return settleDetail.promise;
        return detail('a', detailReads >= 3 ? 'Second answer' : 'Persisted from A');
      }
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') {
        return streamResponse('event: result\ndata: {"sessionId":"a"}\n\n');
      }
      if (url.pathname === '/api/sessions/a/steer') return Response.json({ status: 'accepted' });
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const first = render().sendPrompt({ text: 'First prompt', images: [] });
  await waitFor(() => detailReads >= 2);
  const second = render().sendPrompt({ text: 'Second prompt', images: [] });
  await setImmediate();
  const posts = () => calls.filter(([method]) => method === 'POST').map(([, path]) => path);
  assert.deepEqual(posts(), ['/api/sessions/a/stream']);
  settleDetail.resolve(detail('a', 'First answer'));
  await first;
  await second;
  assert.deepEqual(posts(), ['/api/sessions/a/stream', '/api/sessions/a/stream']);
  assert.equal(JSON.parse(calls.filter(([, path]) => path === '/api/sessions/a/stream').at(-1)?.[2] ?? '{}').message, 'Second prompt');
  assert.equal(render().statusBanner, null);
  assert.deepEqual(transcriptText(render()), ['Second answer']);
});

test('Polling skips the open transcript while a Lite turn is still live [AC:lite-minimal-console#AC-4] [AC:lite-minimal-console#AC-6]', async (t) => {
  const encoder = new TextEncoder();
  let releaseStream!: () => void;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: model\ndata: {"type":"text_delta","text":"partial"}\n\n'));
      releaseStream = () => {
        controller.enqueue(encoder.encode('event: result\ndata: {"sessionId":"a"}\n\n'));
        controller.close();
      };
    },
  });
  let transcript = 'Persisted from A';
  const { render } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') return streamResponse(body);
      if (url.pathname === '/api/sessions/a' && (init?.method ?? 'GET') === 'GET') return detail('a', transcript);
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const sending = render().sendPrompt({ text: 'Draft for A', images: [] });
  await setImmediate();
  transcript = 'Echoed draft';
  document.dispatchEvent(new Event('visibilitychange'));
  await setImmediate();
  assert.equal(render().optimisticUser?.text, 'Draft for A');
  assert.deepEqual(transcriptText(render()), ['Persisted from A']);
  releaseStream();
  await sending;
});

test('Opening the already active Bot does not abort or reload it [AC:lite-minimal-console#AC-6]', async (t) => {
  const { render, calls } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/bots/writer/open' && init?.method === 'POST') {
        return Response.json({ bot: bot('writer'), session: session('bot-writer') });
      }
      if (url.pathname === '/api/sessions/bot-writer') return detail('bot-writer', 'Bot transcript');
    },
  }));
  render();
  await setImmediate();
  await render().openBot('writer');
  const opened = render();
  assert.equal(opened.selectedSessionId, 'bot-writer');
  assert.deepEqual(transcriptText(opened), ['Bot transcript']);
  const before = calls.length;
  await render().openBot('writer');
  const again = render();
  assert.equal(again.selectedSessionId, 'bot-writer');
  assert.deepEqual(transcriptText(again), ['Bot transcript']);
  assert.equal(calls.slice(before).some(([, path]) => path === '/api/bots/writer/open'), false);
});

test('A freshly adopted session survives an in-flight session poll [AC:lite-minimal-console#AC-6]', async (t) => {
  let listReads = 0;
  const staleList = deferred<Response>();
  const opened = deferred<Response>();
  const { render } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions' && (init?.method ?? 'GET') === 'GET') {
        listReads += 1;
        if (listReads > 1) return staleList.promise;
        return Response.json({ sessions: [session('a')] });
      }
      if (url.pathname === '/api/bots/writer/open') return opened.promise;
      if (url.pathname === '/api/sessions/bot-writer') return detail('bot-writer', 'Adopted');
    },
  }));
  render();
  await setImmediate();
  const opening = render().openBot('writer');
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => listReads >= 2);
  opened.resolve(Response.json({ bot: bot('writer'), session: session('bot-writer') }));
  await opening;
  assert.equal(render().selectedSessionId, 'bot-writer');
  staleList.resolve(Response.json({ sessions: [session('a')] }));
  await setImmediate();
  assert.equal(render().selectedSessionId, 'bot-writer');
  assert.ok(render().sessions.some(({ id }) => id === 'bot-writer'));
});

test('A failed model save reports the error message [AC:lite-minimal-console#AC-3]', async (t) => {
  const { render } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a' && init?.method === 'PATCH') {
        return Response.json({ error: 'model refused' }, { status: 500 });
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  await render().selectModel(alternateRef);
  assert.equal(render().statusBanner, '切换模型失败：model refused');
});

test('Switching sessions while a stopping turn settles never submits queued prompt to the new session [AC:multimodal-chat-flow#AC-1]', async (t) => {
  const streamOpen = deferred<void>();
  const streamEnd = deferred<void>();
  const cancelGate = deferred<Response>();
  const postedToB: string[] = [];
  const { render } = useController(t, backend({
    sessions: [session('a'), session('b')],
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') {
        streamOpen.resolve();
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            init.signal?.addEventListener('abort', () => {
              try { controller.error(new DOMException('The operation was aborted', 'AbortError')); } catch {}
            });
            controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"text":"working"}\n\n'));
            await streamEnd.promise;
            try { controller.close(); } catch {}
          },
        });
        return streamResponse(body);
      }
      if (url.pathname === '/api/sessions/a/cancel' && init?.method === 'POST') {
        return cancelGate.promise;
      }
      if (url.pathname.startsWith('/api/sessions/b/') && init?.method === 'POST') {
        postedToB.push(url.pathname);
        return Response.json({ ok: true });
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const firstTurn = render().sendPrompt({ text: 'turn 1', images: [] });
  await streamOpen.promise;
  await setImmediate();

  // Request stop on session a so a subsequent prompt waits for the stopping turn to settle.
  const stopping = render().stopGeneration();
  await setImmediate();
  const queuedForA = render().sendPrompt({
    text: 'secret intended for session a',
    images: [],
    attachmentIds: ['att-a'],
  });
  await setImmediate();

  // User switches to session b before session a's stopping turn settles.
  await render().selectSession('b');
  cancelGate.resolve(Response.json({ ok: true }));
  streamEnd.resolve();
  await Promise.allSettled([firstTurn, stopping, queuedForA]);
  await setImmediate();

  assert.deepEqual(postedToB, []);
});

test('Round-trip A -> B -> A while stopping A drops the queued prompt instead of posting stale draft to A [AC:multimodal-chat-flow#AC-1]', async (t) => {
  const streamOpen = deferred<void>();
  const streamEnd = deferred<void>();
  const cancelGate = deferred<Response>();
  const aStreams: string[] = [];
  const { render } = useController(t, backend({
    sessions: [session('a'), session('b')],
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') {
        aStreams.push(typeof init.body === 'string' ? init.body : '');
        if (aStreams.length === 1) {
          streamOpen.resolve();
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              init.signal?.addEventListener('abort', () => {
                try { controller.error(new DOMException('The operation was aborted', 'AbortError')); } catch {}
              });
              controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"text":"working"}\n\n'));
              await streamEnd.promise;
              try { controller.close(); } catch {}
            },
          });
          return streamResponse(body);
        }
        return streamResponse('event: result\ndata: {"sessionId":"a"}\n\n');
      }
      if (url.pathname === '/api/sessions/a/cancel' && init?.method === 'POST') {
        return cancelGate.promise;
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const firstTurn = render().sendPrompt({ text: 'turn 1', images: [] });
  await streamOpen.promise;
  await setImmediate();

  const stopping = render().stopGeneration();
  await setImmediate();
  const queuedForA = render().sendPrompt({
    text: 'stale draft before round-trip',
    images: [],
    attachmentIds: ['att-stale'],
  });
  await setImmediate();

  // Navigate A -> B -> A before stop settles; detach already invalidated the queued draft.
  await render().selectSession('b');
  await render().selectSession('a');
  cancelGate.resolve(Response.json({ ok: true }));
  streamEnd.resolve();
  await Promise.allSettled([firstTurn, stopping, queuedForA]);
  await setImmediate();

  assert.equal(aStreams.length, 1);
});

test('Unmounting Lite while stopping A drops the queued draft instead of posting after unmount [AC:multimodal-chat-flow#AC-1]', async (t) => {
  const streamOpen = deferred<void>();
  const streamEnd = deferred<void>();
  const cancelGate = deferred<Response>();
  const aStreams: string[] = [];
  const { render, unmount } = useController(t, backend({
    sessions: [session('a')],
    onRequest(url, init) {
      if (url.pathname === '/api/sessions/a/stream' && init?.method === 'POST') {
        aStreams.push(typeof init.body === 'string' ? init.body : '');
        if (aStreams.length === 1) {
          streamOpen.resolve();
          const body = new ReadableStream<Uint8Array>({
            async start(controller) {
              init.signal?.addEventListener('abort', () => {
                try { controller.error(new DOMException('The operation was aborted', 'AbortError')); } catch {}
              });
              controller.enqueue(new TextEncoder().encode('event: delta\ndata: {"text":"working"}\n\n'));
              await streamEnd.promise;
              try { controller.close(); } catch {}
            },
          });
          return streamResponse(body);
        }
        return streamResponse('event: result\ndata: {"sessionId":"a"}\n\n');
      }
      if (url.pathname === '/api/sessions/a/cancel' && init?.method === 'POST') {
        return cancelGate.promise;
      }
    },
  }));
  render();
  await setImmediate();
  await render().selectSession('a');
  const firstTurn = render().sendPrompt({ text: 'turn 1', images: [] });
  await streamOpen.promise;
  await setImmediate();

  const stopping = render().stopGeneration();
  await setImmediate();
  const queuedForA = render().sendPrompt({
    text: 'stale draft before leaving Lite',
    images: [],
    attachmentIds: ['att-unmount'],
  });
  await setImmediate();

  // User navigates to /full, unmounting Lite before stop settles.
  unmount();
  cancelGate.resolve(Response.json({ ok: true }));
  streamEnd.resolve();
  await Promise.allSettled([firstTurn, stopping, queuedForA]);
  await setImmediate();

  assert.equal(aStreams.length, 1);
});

test('Lite workspace retains unsent drafts per bot/session, migrates new-chat drafts on creation, and cleans up on delete/unmount [AC:composer-draft-per-session#AC-4] [AC:composer-draft-per-session#AC-6]', async (t) => {
  const { render, unmount } = useController(t, backend({
    onRequest(url, init) {
      if (url.pathname === '/api/bots' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ bots: [bot('alpha'), bot('beta')] });
      }
      if (url.pathname === '/api/bots/alpha/open' && init?.method === 'POST') {
        return Response.json({ bot: bot('alpha'), session: session('bot-alpha') });
      }
      if (url.pathname === '/api/bots/beta/open' && init?.method === 'POST') {
        return Response.json({ bot: bot('beta'), session: session('bot-beta') });
      }
      if (url.pathname === '/api/sessions/bot-alpha') return detail('bot-alpha', 'Alpha history');
      if (url.pathname === '/api/sessions/bot-beta') return detail('bot-beta', 'Beta history');
      if (url.pathname === '/api/sessions' && init?.method === 'POST') {
        return Response.json({ session: session('fresh-1') });
      }
      if (url.pathname === '/api/sessions/fresh-1/stream' && init?.method === 'POST') {
        return streamResponse('event: result\ndata: {"sessionId":"fresh-1"}\n\n');
      }
      if (url.pathname === '/api/sessions/fresh-1' && (init?.method ?? 'GET') === 'GET') {
        return detail('fresh-1', 'Fresh answer');
      }
      if (url.pathname === '/api/sessions/a' && init?.method === 'DELETE') {
        return Response.json({ ok: true });
      }
    },
  }));
  type DraftAwareController = LiteWorkspaceController & {
    draftKey: string;
    draftStore: {
      read(key: string): { text: string; images: Array<{ id: string; dataUrl?: string }>; textFiles: unknown[] };
      write(key: string, draft: { text: string; images: Array<{ id: string; name: string; mimeType: string; dataUrl: string; dataBase64: string; sizeBytes: number }>; textFiles: never[] }): void;
    };
  };

  render();
  await setImmediate();

  // Save a draft in new chat, then open Bot Alpha: new-chat draft must NOT leak into Bot Alpha!
  let view = render() as DraftAwareController;
  assert.equal(view.draftKey, 'session:new');
  view.draftStore.write(view.draftKey, { text: 'new-chat-draft', images: [], textFiles: [] });

  await view.openBot('alpha');
  view = render() as DraftAwareController;
  assert.equal(view.draftKey, 'session:bot-alpha');
  assert.equal(view.draftStore.read(view.draftKey).text, '');
  assert.equal(view.draftStore.read('session:new').text, 'new-chat-draft');

  // Type a draft in Bot Alpha, switch to Bot Beta, then return to Bot Alpha.
  view.draftStore.write(view.draftKey, { text: '草稿-A-测试', images: [], textFiles: [] });
  await view.openBot('beta');
  view = render() as DraftAwareController;
  assert.equal(view.draftKey, 'session:bot-beta');
  assert.equal(view.draftStore.read(view.draftKey).text, '');

  await view.openBot('alpha');
  view = render() as DraftAwareController;
  assert.equal(view.draftKey, 'session:bot-alpha');
  assert.equal(view.draftStore.read(view.draftKey).text, '草稿-A-测试');

  // New chat sends message 1 and user types follow-up before session adoption: draft migrates to created session.
  view.startNewChat();
  view = render() as DraftAwareController;
  assert.equal(view.draftKey, 'session:new');
  view.draftStore.write('session:new', { text: 'typing-while-creating', images: [], textFiles: [] });
  await view.sendPrompt({ text: 'first prompt', images: [] });
  view = render() as DraftAwareController;
  assert.equal(view.draftKey, 'session:fresh-1');
  assert.equal(view.draftStore.read('session:fresh-1').text, 'typing-while-creating');
  assert.equal(view.draftStore.read('session:new').text, '');

  // Deleting a session discards its draft and revokes its staged preview blob URL.
  const revoked: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => { revoked.push(String(url)); };
  try {
    view.draftStore.write('session:a', {
      text: 'delete me',
      images: [{ id: 'del-1', name: 'a.png', mimeType: 'image/png', dataUrl: 'blob:del-a', dataBase64: '', sizeBytes: 4 }],
      textFiles: [],
    });
    view.draftStore.write('session:b', {
      text: 'unmount me',
      images: [{ id: 'unm-1', name: 'b.png', mimeType: 'image/png', dataUrl: 'blob:unm-b', dataBase64: '', sizeBytes: 4 }],
      textFiles: [],
    });
    await view.deleteSession('a');
    assert.equal(view.draftStore.read('session:a').text, '');
    assert.deepEqual(revoked, ['blob:del-a']);
    unmount();
    assert.deepEqual(revoked, ['blob:del-a', 'blob:unm-b']);
  } finally {
    URL.revokeObjectURL = originalRevoke;
  }
});
