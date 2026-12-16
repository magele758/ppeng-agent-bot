import assert from 'node:assert/strict';
import test from 'node:test';
import { UNBOUND_LIVE_TURN } from '../live-turn-session.ts';
import {
  applyLiteSseEvent,
  beginLiteStream,
  bindLiteOptimistic,
  bindLiteStreamSession,
  createIdleStreamState,
  detachLiteStreamIfForeign,
  extractSseSessionId,
  finishLiteStream,
  isTerminalSseEvent,
  optimisticVisibleForSelection,
  streamVisibleForSelection,
} from './stream-reducer.ts';
import type { LiteLiveStreamState, LiteSsePayload } from './types.ts';

const AC4 = '[AC:lite-minimal-console#AC-4]';
const AC6 = '[AC:lite-minimal-console#AC-6]';

function arm(owner: string | null = null): LiteLiveStreamState {
  return beginLiteStream(createIdleStreamState(), owner);
}

function feed(state: LiteLiveStreamState, event: string, payload: LiteSsePayload): LiteLiveStreamState {
  return applyLiteSseEvent(state, state.generation, event, payload);
}

test(`text and reasoning deltas merge, then a tool call streams args ${AC4}`, () => {
  let state = arm('sess-a');
  assert.equal(state.streaming, true);
  assert.equal(state.waiting, true);
  assert.equal(state.segments.length, 0);

  state = feed(state, 'model', { type: 'text_delta', text: 'Hello\n' });
  state = feed(state, 'model', { type: 'text_delta', text: 'Hello\nworld' });
  const text = state.segments[0];
  assert.equal(text?.kind, 'text');
  if (text?.kind !== 'text') return;
  assert.equal(text.raw, 'Hello\nworld');
  assert.match(text.html, /Hello/);
  assert.match(text.html, /world/);
  assert.equal(state.waiting, false);
  assert.equal(state.streaming, true);

  state = feed(state, 'model', { type: 'reasoning_delta', text: 'think' });
  state = feed(state, 'model', { type: 'reasoning_delta', text: 'ing' });
  const reasoning = state.segments[1];
  assert.equal(reasoning?.kind, 'reasoning');
  if (reasoning?.kind !== 'reasoning') return;
  assert.equal(reasoning.text, 'thinking');

  state = feed(state, 'model', { type: 'tool_call_start', toolCallId: 'c1', name: 'bash' });
  state = feed(state, 'model', { type: 'tool_call_delta', toolCallId: 'c1', argumentsFragment: '{"cmd":' });
  state = feed(state, 'model', { type: 'tool_call_delta', toolCallId: 'c1', argumentsFragment: '"ls"}' });
  const tool = state.segments[2];
  assert.equal(tool?.kind, 'tool');
  if (tool?.kind !== 'tool') return;
  assert.equal(tool.name, 'bash');
  assert.equal(tool.args, '{"cmd":"ls"}');
  assert.equal(state.segments[0]?.kind, 'text');
});

test(`stream_reset drops partial output and the next delta starts clean ${AC4}`, () => {
  let state = arm('sess-a');
  state = feed(state, 'model', { type: 'text_delta', text: 'partial' });
  state = feed(state, 'model', { type: 'stream_reset' });
  assert.equal(state.segments.length, 0);
  assert.equal(state.waiting, true);
  assert.equal(state.streaming, true);
  state = feed(state, 'model', { type: 'text_delta', text: 'fresh' });
  assert.equal(state.segments.length, 1);
  const text = state.segments[0];
  assert.equal(text?.kind, 'text');
  if (text?.kind !== 'text') return;
  assert.equal(text.raw, 'fresh');
  assert.equal(state.waiting, false);
});

test(`a2ui envelopes coalesce by surface and keep the createSurface catalog ${AC4}`, () => {
  let state = arm('sess-a');
  const update = {
    version: 'v0.9' as const,
    updateComponents: { surfaceId: 'card', components: [] },
  };
  const create = {
    version: 'v0.9' as const,
    createSurface: { surfaceId: 'card', catalogId: 'catalog-1' },
  };
  state = feed(state, 'model', { type: 'a2ui_message', surfaceId: 'card', envelope: update });
  state = feed(state, 'model', { type: 'a2ui_message', surfaceId: 'card', envelope: create });
  state = feed(state, 'model', {
    type: 'a2ui_message',
    surfaceId: 'other',
    envelope: { version: 'v0.9', createSurface: { surfaceId: 'other', catalogId: 'catalog-2' } },
  });
  assert.equal(state.segments.length, 2);
  const card = state.segments[0];
  const other = state.segments[1];
  assert.equal(card?.kind, 'a2ui');
  assert.equal(other?.kind, 'a2ui');
  if (card?.kind !== 'a2ui' || other?.kind !== 'a2ui') return;
  assert.equal(card.surfaceId, 'card');
  assert.equal(card.catalogId, 'catalog-1');
  assert.equal(card.envelopes.length, 2);
  assert.equal(other.catalogId, 'catalog-2');
  assert.equal(state.waiting, false);
});

test(`clock marks stay in the raw delta and leave the rendered html ${AC4}`, () => {
  let state = arm('sess-a');
  state = feed(state, 'model', { type: 'text_delta', text: '[conversation-clock]\nHello <b>there</b>' });
  const text = state.segments[0];
  assert.equal(text?.kind, 'text');
  if (text?.kind !== 'text') return;
  assert.match(text.raw, /conversation-clock/);
  assert.equal(text.html.includes('conversation-clock'), false);
  assert.equal(text.html.includes('<b>'), false);
  assert.match(text.html, /Hello/);
});

test(`error ends the stream and terminal events are recognized ${AC4}`, () => {
  let state = arm('sess-a');
  state = feed(state, 'error', { message: 'upstream down' });
  assert.equal(state.streaming, false);
  assert.equal(state.waiting, false);
  assert.equal(state.error, 'upstream down');
  assert.equal(isTerminalSseEvent('error', {}), true);
  assert.equal(isTerminalSseEvent('result', {}), true);
  assert.equal(isTerminalSseEvent('model', { type: 'done' }), false);
  assert.equal(isTerminalSseEvent('model', { type: 'text_delta' }), false);
  const finished = finishLiteStream(arm('sess-a'), arm('sess-a').generation, 'stopped');
  assert.equal(finished.streaming, false);
  assert.equal(finished.error, 'stopped');
});

test(`session and result events bind an unbound stream once ${AC4}`, () => {
  assert.equal(extractSseSessionId('session', { session: { id: 'sess-new' } }), 'sess-new');
  assert.equal(extractSseSessionId('result', { sessionId: 'sess-result' }), 'sess-result');
  assert.equal(extractSseSessionId('model', { sessionId: 'ignored' }), null);
  assert.equal(extractSseSessionId('session', { session: { id: '' }, sessionId: 'fallback' }), 'fallback');

  let state = arm(null);
  assert.equal(state.ownerSessionId, UNBOUND_LIVE_TURN);
  assert.equal(streamVisibleForSelection(state, null), true);
  state = feed(state, 'session', { session: { id: 'sess-new' } });
  assert.equal(state.ownerSessionId, 'sess-new');
  assert.equal(streamVisibleForSelection(state, 'sess-new'), true);
  assert.equal(streamVisibleForSelection(state, null), false);
  state = feed(state, 'result', { sessionId: 'other' });
  assert.equal(state.ownerSessionId, 'sess-new');

  const rebound = bindLiteStreamSession(state, state.generation, 'nope');
  assert.equal(rebound.ownerSessionId, 'sess-new');
  const staleBind = bindLiteStreamSession(arm(null), 0, 'late');
  assert.equal(staleBind.ownerSessionId, UNBOUND_LIVE_TURN);
});

test(`switching session or bot detaches the live turn and drops stale deltas ${AC6}`, () => {
  let state = arm('bot-a');
  state = feed(state, 'model', { type: 'text_delta', text: 'from bot a' });
  const generation = state.generation;
  assert.equal(streamVisibleForSelection(state, 'bot-b'), false);
  assert.equal(streamVisibleForSelection(state, 'bot-a'), true);

  const detached = detachLiteStreamIfForeign(state, 'bot-b');
  assert.equal(detached.ownerSessionId, null);
  assert.equal(detached.streaming, false);
  assert.equal(detached.waiting, false);
  assert.equal(detached.segments.length, 0);
  assert.equal(detached.error, null);
  assert.equal(detached.generation, generation + 1);

  const leaked = applyLiteSseEvent(detached, generation, 'model', { type: 'text_delta', text: 'leak' });
  assert.equal(leaked.segments.length, 0);
  assert.equal(leaked.generation, detached.generation);

  const same = detachLiteStreamIfForeign(state, 'bot-a');
  assert.equal(same.generation, generation);
  assert.equal(same.segments.length, 1);

  const cleared = detachLiteStreamIfForeign(state, null);
  assert.equal(cleared.segments.length, 0);
  assert.equal(cleared.generation, generation + 1);
});

test(`optimistic bubbles follow the selected session and bind once ${AC6}`, () => {
  const fresh = { sessionId: UNBOUND_LIVE_TURN, text: 'draft', imagePreviews: [] };
  assert.equal(optimisticVisibleForSelection(fresh, null)?.text, 'draft');
  assert.equal(optimisticVisibleForSelection(fresh, 'sess-b'), null);
  const bound = bindLiteOptimistic(fresh, 'sess-a');
  assert.equal(bound?.sessionId, 'sess-a');
  assert.equal(bindLiteOptimistic(bound, 'sess-b')?.sessionId, 'sess-a');
  assert.equal(optimisticVisibleForSelection(bound, 'sess-a')?.text, 'draft');
  assert.equal(optimisticVisibleForSelection(bound, 'sess-b'), null);
  assert.equal(optimisticVisibleForSelection(null, 'sess-a'), null);

  const owned = arm('sess-a');
  const wrongFinish = finishLiteStream(owned, owned.generation + 1, 'nope');
  assert.equal(wrongFinish.streaming, true);
  assert.equal(wrongFinish.error, null);
});

test(`mid-turn model done is not terminal and a blank tool name stays empty ${AC4}`, () => {
  const toolUseDone = { type: 'done', stopReason: 'tool_use' } as LiteSsePayload;
  assert.equal(isTerminalSseEvent('model', toolUseDone), false);
  assert.equal(isTerminalSseEvent('model', { type: 'done' }), false);
  assert.equal(isTerminalSseEvent('result', toolUseDone), true);
  assert.equal(isTerminalSseEvent('error', { message: 'upstream down' }), true);

  let state = arm('sess-a');
  state = feed(state, 'model', { type: 'text_delta', text: 'before tool' });
  state = feed(state, 'model', toolUseDone);
  assert.equal(state.streaming, true);
  assert.equal(state.waiting, false);
  assert.equal(state.segments.length, 1);

  state = feed(state, 'model', { type: 'tool_call_start', toolCallId: 'bare' });
  state = feed(state, 'model', { type: 'tool_call_start', toolCallId: 'blank', name: '   ' });
  const bare = state.segments[1];
  const blank = state.segments[2];
  assert.equal(bare?.kind, 'tool');
  assert.equal(blank?.kind, 'tool');
  if (bare?.kind !== 'tool' || blank?.kind !== 'tool') return;
  assert.equal(bare.name, '');
  assert.equal(blank.name, '');
  assert.equal(state.streaming, true);
});

test(`an idle stream is not detached and a missing a2ui envelope is ignored ${AC4} ${AC6}`, () => {
  const idle = createIdleStreamState(4);
  const kept = detachLiteStreamIfForeign(idle, 'sess-a');
  assert.equal(kept.generation, 4);
  assert.equal(kept.ownerSessionId, null);

  let state = arm('sess-a');
  state = feed(state, 'model', { type: 'a2ui_message', surfaceId: 'card' });
  assert.equal(state.segments.length, 0);
  assert.equal(state.waiting, true);
});
