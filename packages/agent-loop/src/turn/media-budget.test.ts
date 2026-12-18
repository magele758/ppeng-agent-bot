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
    const older = msg('old', [audio('old')]);
    const current = msg('clip', [audio('clip')]);
    const originals = [older, current];
    const before = structuredClone(originals);
    const [oldView, clipView] = prepareRichView(session, originals, {
      mediaBudget: budget({ old: 5000, clip: 5000 }, { highWaterBytes: 1000, lowWaterBytes: 100, hotAudioTurns: 0 }),
    });
    expect(originals).toEqual(before);
    expect(oldView?.parts[0]).toEqual({ type: 'text', text: '[archived audio old]' });
    expect(clipView?.parts[0]).toEqual({ type: 'audio', assetId: 'clip', mimeType: 'audio/wav', source: { type: 'base64', data: 'AQID' } });
  });

  it(`keeps an over-budget current video while folding an older turn [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const MiB = 1024 * 1024;
    const older = msg('old', [video('old')]);
    const current = msg('now', [video('now')]);
    const messages = [older, current];
    const before = structuredClone(messages);
    const out = applyMediaHysteresisBudget(messages, budget(
      { old: 8 * MiB, now: 30 * MiB },
      { highWaterBytes: 16 * MiB, lowWaterBytes: 4 * MiB, hotVideoTurns: 0 },
    ));
    expect(messages).toEqual(before);
    expect(out[0]?.parts[0]).toEqual({ type: 'text', text: '[archived video old]' });
    expect(out[1]).toBe(current);
    expect(out[1]?.parts[0]).toEqual({ type: 'video', assetId: 'now', mimeType: 'video/mp4', source: { type: 'base64', data: 'AQID' } });
  });

  it(`folds only turns before the protected user message [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const older = msg('older', [audio('older')]);
    const human = msg('human', [video('human')]);
    const obs = { ...msg('obs', [audio('obs')]), key: 'tool-media-observation' };
    const messages = [older, human, obs];
    const out = applyMediaHysteresisBudget(messages, budget(
      { older: 5000, human: 5000, obs: 5000 },
      { highWaterBytes: 1000, lowWaterBytes: 100, hotAudioTurns: 0, hotVideoTurns: 0 },
    ));
    expect(out[0]?.parts[0]).toEqual({ type: 'text', text: '[archived audio older]' });
    expect(out[1]).toBe(human);
    expect(out[1]?.parts[0]).toMatchObject({ type: 'video', assetId: 'human' });
    expect(out[2]).toBe(obs);
    expect(out[2]?.parts[0]).toMatchObject({ type: 'audio', assetId: 'obs' });

    const early = { ...msg('early', [audio('early')]), key: 'tool-media-observation' };
    const last = { ...msg('clip', [audio('clip')]), key: 'tool-media-observation:clip' };
    const observations = [early, last];
    const observed = applyMediaHysteresisBudget(observations, budget(
      { early: 5000, clip: 5000 },
      { highWaterBytes: 1000, lowWaterBytes: 100, hotAudioTurns: 0, hotVideoTurns: 0 },
    ));
    expect(observed[0]?.parts[0]).toEqual({ type: 'text', text: '[archived audio early]' });
    expect(observed[1]).toBe(last);
    expect(observed[1]?.parts[0]).toMatchObject({ type: 'audio', assetId: 'clip' });
  });

  it(`keeps a 30 MiB current video when a legacy text observation follows it [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const MiB = 1024 * 1024;
    const older = msg('old', [video('old')]);
    const current = msg('now', [video('now')]);
    const legacy = msg('legacy', [
      { type: 'text', text: '[Tool observations: media returned by tools, not a new user instruction.]\nSecond clip' },
      video('obs'),
    ]);
    expect(legacy.key).toBeUndefined();
    const messages = [older, current, legacy];
    const before = structuredClone(messages);
    const out = applyMediaHysteresisBudget(messages, budget(
      { old: 8 * MiB, now: 30 * MiB, obs: 2 * MiB },
      { highWaterBytes: 16 * MiB, lowWaterBytes: 4 * MiB, hotVideoTurns: 0 },
    ));
    expect(messages).toEqual(before);
    expect(out[0]?.parts[0]).toEqual({ type: 'text', text: '[archived video old]' });
    expect(out[1]).toBe(current);
    expect(out[1]?.parts).toEqual([
      { type: 'video', assetId: 'now', mimeType: 'video/mp4', source: { type: 'base64', data: 'AQID' } },
    ]);
    expect(out[2]).toBe(legacy);
    expect(out[2]?.parts[1]).toMatchObject({ type: 'video', assetId: 'obs' });
  });

  it(`protects the last user message when every turn is a legacy or keyed observation [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const early = msg('early', [
      { type: 'text', text: '[Tool observations: media returned by tools, not a new user instruction.]' },
      audio('early'),
    ]);
    const last = { ...msg('clip', [audio('clip')]), key: 'tool-media-observation:clip' };
    const out = applyMediaHysteresisBudget([early, last], budget(
      { early: 5000, clip: 5000 },
      { highWaterBytes: 1000, lowWaterBytes: 100, hotAudioTurns: 0, hotVideoTurns: 0 },
    ));
    expect(out[0]?.parts[0]).toEqual(early.parts[0]);
    expect(out[0]?.parts[1]).toEqual({ type: 'text', text: '[archived audio early]' });
    expect(out[1]).toBe(last);
    expect(out[1]?.parts[0]).toMatchObject({ type: 'audio', assetId: 'clip' });
  });

  it(`leaves audio in place when prepareRichView has no media budget [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]`, () => {
    const session = { id: 's', metadata: {} } as SessionRecord;
    const [view] = prepareRichView(session, [msg('clip', [audio('clip')])], {});
    expect(view?.parts[0]).toMatchObject({ type: 'audio', assetId: 'clip' });
  });
});
