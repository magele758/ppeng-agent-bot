import { describe, expect, it } from 'vitest';
import type { AudioPart, SessionMessage, SessionRecord, VideoPart } from '../types.js';
import { applyMediaHysteresisBudget, type MediaHysteresisBudgetOptions } from './media-budget.js';
import { prepareRichView } from './prepare-view.js';


function msg(id: string, parts: SessionMessage['parts']): SessionMessage {
  return { id, sessionId: 's', role: 'user', parts, createdAt: '2026-12-18T00:00:00.000Z' };
}

function audio(id: string): AudioPart {
  return { type: 'audio', assetId: id, mimeType: 'audio/wav', source: { type: 'base64', data: 'AQID' } };
}

function video(id: string): VideoPart {
  return { type: 'video', assetId: id, mimeType: 'video/mp4', source: { type: 'base64', data: 'AQID' } };
}

function budget(bytes: Record<string, number>, extra: Partial<MediaHysteresisBudgetOptions> = {}): MediaHysteresisBudgetOptions {
  return {
    highWaterBytes: 1000,
    lowWaterBytes: 500,
    hotAudioTurns: 5,
    hotVideoTurns: 5,
    estimateBytes: (part) => bytes[part.assetId] ?? 0,
    formatArchivedPlaceholder: (part) => `[archived ${part.type} ${part.assetId}]`,
    ...extra,
  };
}

describe('applyMediaHysteresisBudget', () => {
  it(`leaves the historical prefix untouched at or below low water [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const messages = [msg('old', [audio('old')]), msg('new', [audio('new')])];
    const out = applyMediaHysteresisBudget(messages, budget({ old: 100, new: 100 }, { hotAudioTurns: 0, lowWaterBytes: 500 }));
    expect(out[0]).toBe(messages[0]);
    expect(out[1]).toBe(messages[1]);
    expect(out[0]?.parts[0]).toMatchObject({ type: 'audio', assetId: 'old' });
  });

  it(`does not evict hot media between the low and high marks [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const messages = [msg('a', [audio('a')])];
    const out = applyMediaHysteresisBudget(messages, budget({ a: 100 }, { lowWaterBytes: 50, highWaterBytes: 1000, hotAudioTurns: 5 }));
    expect(out[0]).toBe(messages[0]);
    expect(out[0]?.parts[0]).toMatchObject({ type: 'audio' });
  });

  it(`batch-evicts the oldest media down to low water when over the high mark [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const messages = ['a', 'b', 'c', 'd', 'e'].map((id) => msg(id, [audio(id)]));
    const before = structuredClone(messages);
    const out = applyMediaHysteresisBudget(messages, budget({ a: 400, b: 400, c: 400, d: 400, e: 400 }, { highWaterBytes: 1000, lowWaterBytes: 500 }));
    expect(messages).toEqual(before);
    expect(out.slice(0, 4).map((message) => message.parts[0])).toEqual([
      { type: 'text', text: '[archived audio a]' },
      { type: 'text', text: '[archived audio b]' },
      { type: 'text', text: '[archived audio c]' },
      { type: 'text', text: '[archived audio d]' },
    ]);
    expect(out[4]).toBe(messages[4]);
    expect(out[0]).not.toBe(messages[0]);
  });

  it(`drops a cold prefix in one batch once low water is exceeded [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const messages = [msg('old', [audio('old')]), msg('mid', [video('mid')]), msg('new', [audio('new')])];
    const out = applyMediaHysteresisBudget(messages, budget(
      { old: 100, mid: 100, new: 100 },
      { lowWaterBytes: 200, highWaterBytes: 1000, hotAudioTurns: 1, hotVideoTurns: 1 },
    ));
    expect(out[0]?.parts[0]).toEqual({ type: 'text', text: '[archived audio old]' });
    expect(out[1]).toBe(messages[1]);
    expect(out[2]).toBe(messages[2]);
    expect(out[1]?.parts[0]).toMatchObject({ type: 'video', assetId: 'mid' });
  });

  it(`projects an over-budget audio through prepareRichView without mutating history [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const session = { id: 's', metadata: {} } as SessionRecord;
    const original = msg('clip', [audio('clip')]);
    const before = structuredClone(original);
    const [view] = prepareRichView(session, [original], {
      mediaBudget: budget({ clip: 5000 }, { highWaterBytes: 1000, lowWaterBytes: 100, hotAudioTurns: 0 }),
    });
    expect(original).toEqual(before);
    expect(view?.parts[0]).toEqual({ type: 'text', text: '[archived audio clip]' });
  });

  it(`leaves audio in place when prepareRichView has no media budget [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const session = { id: 's', metadata: {} } as SessionRecord;
    const [view] = prepareRichView(session, [msg('clip', [audio('clip')])], {});
    expect(view?.parts[0]).toMatchObject({ type: 'audio', assetId: 'clip' });
  });
});
