import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelProvidersResponse } from '../model-providers.ts';
import type { ApprovalItem, BotInfo, SessionSummary } from '../types.ts';
import {
  deriveModelCatalogState,
  fileDataUrlToBase64,
  filterLiteSessions,
  filterSessionPendingApprovals,
  groupSessionsByDate,
  LITE_MAX_IMAGE_BYTES,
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

test('Lite image helpers strip only a base64 data URL prefix and expose the 8 MiB limit', () => {
  const payload = 'aGVsbG8=';
  assert.equal(fileDataUrlToBase64(`data:image/png;base64,${payload}`), payload);
  assert.equal(fileDataUrlToBase64(`DATA:image/svg+xml;charset=utf-8;BASE64,${payload}`), payload);
  assert.equal(fileDataUrlToBase64('data:;base64,'), '');
  assert.equal(fileDataUrlToBase64(payload), payload);
  assert.equal(fileDataUrlToBase64('data:text/plain,hello'), 'data:text/plain,hello');
  assert.equal(fileDataUrlToBase64('data:image/png;base64'), 'data:image/png;base64');
  assert.equal(LITE_MAX_IMAGE_BYTES, 8 * 1024 * 1024);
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
