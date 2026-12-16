import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelProvidersResponse } from '../model-providers.ts';
import type { ApprovalItem, BotInfo, SessionSummary } from '../types.ts';
import { uploadLiteImageBase64 } from './api.ts';
import {
  deriveModelCatalogState,
  fileDataUrlToBase64,
  filterLiteSessions,
  filterSessionPendingApprovals,
  groupSessionsByDate,
  isAllowedLiteImageMime,
  isLiteImageBase64WithinLimit,
  isLiteImageWithinBytes,
  LITE_ALLOWED_IMAGE_MIMES,
  LITE_IMAGE_ACCEPT,
  LITE_MAX_IMAGE_BASE64_CHARS,
  LITE_MAX_IMAGE_BYTES,
  LITE_MAX_IMAGES_PER_MESSAGE,
  normalizeLiteImageMime,
  sortSessionsNewest,
  visibleLiteBots,
} from './session-list.ts';

const NOW = new Date(2026, 11, 16, 12).getTime();

function date(daysAgo: number, hour = 12): string {
  return new Date(2026, 11, 16 - daysAgo, hour).toISOString();
}

function session(id: string, fields: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: '', agentId: 'general', mode: 'chat', status: 'idle', ...fields };
}

test('Lite search matches the shared session history [AC:lite-minimal-console#AC-3]', () => {
  const labHistory = Object.freeze([
    session('planning', { title: 'Plan Release', updatedAt: date(0) }),
    session('release_task', { title: 'Weekly planning', mode: 'task', updatedAt: date(2) }),
    session('monthly', { title: 'Monthly retro', updatedAt: date(9) }),
    session('bot_chat', { title: 'Release Bot', metadata: { botId: 'build' }, updatedAt: date(0) }),
    session('subagent', { title: 'Release subagent', mode: 'subagent' }),
    session('teammate', { title: 'Release teammate', mode: 'teammate' }),
    session('agent_session', { agentId: 'release-helper' }),
  ]);
  const canonicalIds = new Set(['bot_chat']);

  const matches = filterLiteSessions(labHistory, '  RELEASE  ', canonicalIds);
  assert.deepEqual(groupSessionsByDate(matches, NOW), [
    { key: 'today', sessions: [labHistory[0]] },
    { key: 'week', sessions: [labHistory[1]] },
  ]);
  assert.equal(matches[1], labHistory[1]);
  assert.deepEqual(filterLiteSessions(labHistory, '   ', canonicalIds), [
    labHistory[0], labHistory[1], labHistory[2], labHistory[6],
  ]);
  assert.deepEqual(filterLiteSessions(labHistory, 'bot_chat'), [labHistory[3]]);
  assert.deepEqual(filterLiteSessions(labHistory, 'no match'), []);
});

test('Lite groups by the local calendar day of the most recent session activity', () => {
  const labHistory = Object.freeze([
    session('seven-days-ago', { updatedAt: date(7, 23) }),
    session('today-at-midnight', { updatedAt: date(0, 0) }),
    session('yesterday', { updatedAt: date(1, 23) }),
    session('today-latest', { createdAt: date(9), updatedAt: date(0) }),
    session('six-days-ago', { updatedAt: date(6) }),
  ]);

  assert.deepEqual(sortSessionsNewest(labHistory), [
    labHistory[3], labHistory[1], labHistory[2], labHistory[4], labHistory[0],
  ]);
  assert.deepEqual(groupSessionsByDate(labHistory, NOW), [
    { key: 'today', sessions: [labHistory[3], labHistory[1]] },
    { key: 'week', sessions: [labHistory[2], labHistory[4]] },
    { key: 'earlier', sessions: [labHistory[0]] },
  ]);
});

test('Lite keeps older sessions with missing dates and omits empty groups', () => {
  const labHistory = [
    session('unknown'),
    session('invalid', { updatedAt: 'unavailable' }),
    session('created-recently', { createdAt: date(2) }),
    session('old-with-creation-date', { updatedAt: 'unavailable', createdAt: date(10) }),
    session('valid-update', { updatedAt: date(10) }),
  ];

  assert.deepEqual(groupSessionsByDate(labHistory, NOW), [
    { key: 'week', sessions: [labHistory[2]] },
    { key: 'earlier', sessions: [labHistory[3], labHistory[4], labHistory[0], labHistory[1]] },
  ]);
  assert.deepEqual(groupSessionsByDate([], NOW), []);
});

test('Lite shows visible Bots from the shared roster newest first [AC:lite-minimal-console#AC-3]', () => {
  const bot: BotInfo = {
    id: 'oldest',
    name: 'Writer',
    title: '',
    description: '',
    agentId: 'writer',
    canonicalSessionId: 'writer-session',
    hidden: false,
    createdAt: date(15),
    updatedAt: date(10),
  };
  const roster = Object.freeze([
    bot,
    { ...bot, id: 'hidden', hidden: true, updatedAt: date(0) },
    { ...bot, id: 'newest', updatedAt: date(1) },
  ]);

  assert.deepEqual(visibleLiteBots(roster), [roster[2], roster[0]]);
  assert.equal(visibleLiteBots(roster)[0], roster[2]);
  assert.deepEqual(visibleLiteBots([]), []);
});

test('Lite image helpers enforce daemon 1.4 MB body parity, 8-image cap, and exact MIME allowlist [AC:lite-minimal-console#AC-4]', () => {
  const payload = 'aGVsbG8=';
  assert.equal(fileDataUrlToBase64(`data:image/png;base64,${payload}`), payload);
  assert.equal(fileDataUrlToBase64(`DATA:image/svg+xml;charset=utf-8;BASE64,${payload}`), payload);
  assert.equal(fileDataUrlToBase64('data:;base64,'), '');
  assert.equal(fileDataUrlToBase64(payload), payload);
  assert.equal(fileDataUrlToBase64('data:text/plain,hello'), 'data:text/plain,hello');
  assert.equal(fileDataUrlToBase64('data:image/png;base64'), 'data:image/png;base64');

  assert.equal(LITE_MAX_IMAGE_BYTES, 1_400_000);
  assert.equal(LITE_MAX_IMAGES_PER_MESSAGE, 8);
  const worstCaseJsonBytes = JSON.stringify({
    dataBase64: 'A'.repeat(LITE_MAX_IMAGE_BASE64_CHARS),
    mimeType: 'image/jpeg',
  }).length;
  assert.ok(worstCaseJsonBytes < 2_000_000, `expected ${worstCaseJsonBytes} < 2,000,000 daemon body limit`);

  assert.deepEqual([...LITE_ALLOWED_IMAGE_MIMES], ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  assert.equal(LITE_IMAGE_ACCEPT, 'image/png,image/jpeg,image/webp,image/gif');

  assert.equal(normalizeLiteImageMime('image/png'), 'image/png');
  assert.equal(normalizeLiteImageMime('IMAGE/JPEG; charset=utf-8'), 'image/jpeg');
  assert.equal(normalizeLiteImageMime('Image/WebP'), 'image/webp');
  assert.equal(normalizeLiteImageMime('image/gif\n'), 'image/gif');
  assert.equal(isAllowedLiteImageMime('image/png'), true);

  for (const bad of ['image/svg+xml', 'image/heic', 'image/avif', 'image/bmp', 'image/tiff', 'application/pdf', 'text/plain', '', 'image/png\nContent-Type: text/html']) {
    assert.equal(normalizeLiteImageMime(bad), null, bad);
    assert.equal(isAllowedLiteImageMime(bad), false, bad);
  }

  assert.equal(isLiteImageWithinBytes(0), true);
  assert.equal(isLiteImageWithinBytes(LITE_MAX_IMAGE_BYTES), true);
  assert.equal(isLiteImageWithinBytes(LITE_MAX_IMAGE_BYTES + 1), false);
  assert.equal(isLiteImageWithinBytes(-1), false);
  assert.equal(isLiteImageWithinBytes(Number.NaN), false);
  assert.equal(isLiteImageWithinBytes(Number.POSITIVE_INFINITY), false);

  assert.equal(isLiteImageBase64WithinLimit('A'.repeat(LITE_MAX_IMAGE_BASE64_CHARS)), true);
  assert.equal(isLiteImageBase64WithinLimit('A'.repeat(LITE_MAX_IMAGE_BASE64_CHARS + 1)), false);
});

test('uploadLiteImageBase64 forwards AbortSignal, aborts pre/in-flight requests, and enforces MIME/size parity [AC:lite-minimal-console#AC-4]', async (t) => {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ path, init });
    if (path.includes('inflight')) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    }
    return Response.json({ asset: { id: 'img_1', mimeType: 'image/png' } }, { status: 201 });
  });

  const uploaded = await uploadLiteImageBase64('sess 1', {
    dataBase64: 'YWJj',
    mimeType: 'IMAGE/PNG; charset=utf-8',
  });
  assert.deepEqual(uploaded, { id: 'img_1', mimeType: 'image/png' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/sessions/sess%201/images/ingest-base64');
  assert.equal(calls[0].init?.signal, undefined);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { dataBase64: 'YWJj', mimeType: 'image/png' });

  const directController = new AbortController();
  await uploadLiteImageBase64('sess-2', { dataBase64: 'YWJj', mimeType: 'image/jpeg' }, directController.signal);
  assert.equal(calls[1].init?.signal, directController.signal);

  const optionController = new AbortController();
  await uploadLiteImageBase64('sess-3', { dataBase64: 'YWJj', mimeType: 'image/webp' }, { signal: optionController.signal });
  assert.equal(calls[2].init?.signal, optionController.signal);

  const preAborted = new AbortController();
  preAborted.abort();
  const beforePreAbort = calls.length;
  await assert.rejects(
    () => uploadLiteImageBase64('sess-4', { dataBase64: 'YWJj', mimeType: 'image/png' }, preAborted.signal),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  await assert.rejects(
    () => uploadLiteImageBase64('sess-4', { dataBase64: 'YWJj', mimeType: 'image/png' }, { signal: preAborted.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );
  assert.equal(calls.length, beforePreAbort);

  const inFlight = new AbortController();
  const pending = uploadLiteImageBase64('inflight', { dataBase64: 'YWJj', mimeType: 'image/gif' }, inFlight.signal);
  inFlight.abort(new DOMException('Navigated away', 'AbortError'));
  await assert.rejects(
    () => pending,
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  );

  const beforeValidation = calls.length;
  await assert.rejects(
    () => uploadLiteImageBase64('sess-5', { dataBase64: 'YWJj', mimeType: 'image/svg+xml' }),
    /Unsupported image mime/,
  );
  await assert.rejects(
    () => uploadLiteImageBase64('sess-5', {
      dataBase64: 'A'.repeat(LITE_MAX_IMAGE_BASE64_CHARS + 1),
      mimeType: 'image/png',
    }),
    /Image exceeds limit/,
  );
  assert.equal(calls.length, beforeValidation);
});

const defaultModel = { providerId: 'configured', modelId: 'default-chat' };
const sessionModel = { providerId: 'configured', modelId: 'session-chat' };
const envModel = { providerId: '__env__', modelId: 'env-chat' };

function modelCatalog(): ModelProvidersResponse {
  const provider = {
    id: defaultModel.providerId,
    name: 'Configured provider',
    kind: 'openai-compatible' as const,
    baseUrl: 'https://models.example',
    hasApiKey: true,
    apiKeyMasked: '****',
    useJsonMode: false,
    createdAt: date(10),
    updatedAt: date(0),
    source: 'ui' as const,
    models: [
      { id: defaultModel.modelId, enabled: true },
      { id: sessionModel.modelId, enabled: true },
      { id: 'disabled-chat', enabled: false },
    ],
  };
  return {
    catalog: {
      providers: [provider, {
        ...provider,
        id: envModel.providerId,
        source: 'env',
        models: [{ id: envModel.modelId, enabled: true }],
      }],
      defaultRef: defaultModel,
      updatedAt: date(0),
    },
    options: [],
    persisted: true,
    effective: { source: 'env', defaultRef: envModel },
  };
}

test('Lite uses the Lab model catalog and validates the saved session selection [AC:lite-minimal-console#AC-3]', () => {
  const catalog = modelCatalog();
  const state = deriveModelCatalogState(catalog, { modelRef: sessionModel });
  assert.equal(state.loaded, true);
  assert.equal(state.needsSetup, false);
  assert.equal(state.raw, catalog);
  assert.deepEqual(state.options.map(({ providerId, modelId }) => ({ providerId, modelId })), [
    defaultModel, sessionModel,
  ]);
  assert.deepEqual(state.selectedRef, sessionModel);
  assert.deepEqual(state.effectiveRef, envModel);
  assert.deepEqual(deriveModelCatalogState(catalog, { modelRef: envModel }).selectedRef, defaultModel);
  assert.deepEqual(deriveModelCatalogState(catalog, {
    modelRef: { providerId: defaultModel.providerId, modelId: 'disabled-chat' },
  }).selectedRef, defaultModel);
});

test('Lite follows Bot pins and lets unpinned canonical chats follow the default', () => {
  const catalog = modelCatalog();
  assert.deepEqual(deriveModelCatalogState(catalog, {
    canonicalBotChat: true, modelRef: defaultModel, modelOverride: sessionModel,
  }).selectedRef, sessionModel);
  assert.deepEqual(deriveModelCatalogState(catalog, {
    canonicalBotChat: true, modelRef: sessionModel,
  }).selectedRef, defaultModel);
});

test('Lite distinguishes unavailable catalog data from a loaded catalog with no picker options', () => {
  assert.deepEqual(deriveModelCatalogState(null), {
    loaded: false, needsSetup: true, options: [], effectiveRef: null, selectedRef: null, raw: null,
  });
  const catalog = modelCatalog();
  catalog.catalog.providers = catalog.catalog.providers.filter(provider => provider.source === 'env');
  const state = deriveModelCatalogState(catalog);
  assert.equal(state.loaded, true);
  assert.equal(state.needsSetup, true);
  assert.deepEqual(state.options, []);
  assert.equal(state.selectedRef, null);
  assert.deepEqual(state.effectiveRef, envModel);
});

test('Lite shows only pending approvals for the current session [AC:lite-minimal-console#AC-5]', () => {
  const approval: ApprovalItem = {
    id: 'visible', sessionId: 'active', status: 'pending', createdAt: date(0),
    toolName: 'sample_tool', reason: 'Needs confirmation', args: { name: 'sample' },
  };
  const foreign: ApprovalItem = { ...approval, id: 'foreign', sessionId: 'other' };
  const approvals = Object.freeze([
    approval,
    foreign,
    { ...approval, id: 'approved', status: 'approved' as const },
    { ...approval, id: 'rejected', status: 'rejected' as const },
  ]);
  assert.deepEqual(filterSessionPendingApprovals(approvals, 'active'), [approval]);
  assert.deepEqual(filterSessionPendingApprovals(approvals, 'other'), [foreign]);
  assert.deepEqual(filterSessionPendingApprovals(approvals, null), []);
});
