import { expect, it } from 'vitest';
import type { MessagePart } from '../types.js';
import { textSummaryFromParts } from './model-adapters.js';
import { estimateAudioTokens, estimateMessageTokens, estimateVideoTokens } from './token-estimate.js';

const audioTokens: Array<[number | undefined, number]> = [
  [undefined, 3000],
  [0, 3000],
  [-1, 3000],
  [Number.NaN, 3000],
  [Number.POSITIVE_INFINITY, 3000],
  [1, 300],
  [10_000, 320],
  [3_750_000, 120_000],
  [4_000_000, 120_000],
];

const videoTokens: Array<[number | undefined, number]> = [
  [undefined, 10_000],
  [0, 10_000],
  [-1, 10_000],
  [Number.NaN, 10_000],
  [Number.POSITIVE_INFINITY, 10_000],
  [1, 2000],
  [10_000, 2560],
  [781_250, 200_000],
  [800_000, 200_000],
];

it('prices audio and video by duration with flat defaults [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', () => {
  expect(estimateAudioTokens()).toBe(3000);
  expect(estimateVideoTokens()).toBe(10_000);
  for (const [durationMs, tokens] of audioTokens) expect(estimateAudioTokens(durationMs)).toBe(tokens);
  for (const [durationMs, tokens] of videoTokens) expect(estimateVideoTokens(durationMs)).toBe(tokens);

  const audio = { type: 'audio' as const, durationMs: 10_000 };
  const video = { type: 'video' as const, durationMs: 10_000 };
  expect(estimateMessageTokens([{ role: 'user', parts: [audio] }])).toBe(4 + 320);
  expect(estimateMessageTokens([{ role: 'user', parts: [video] }])).toBe(4 + 2560);
  expect(estimateMessageTokens([{ role: 'user', parts: [{ type: 'audio' }] }])).toBe(4 + 3000);
  expect(estimateMessageTokens([{ role: 'user', parts: [{ type: 'video', durationMs: 0 }] }])).toBe(4 + 10_000);
  expect(estimateMessageTokens([{ role: 'user', parts: [{ type: 'video', durationMs: Number.NaN }] }])).toBe(4 + 10_000);
  expect(estimateMessageTokens([{ role: 'user', parts: [{ type: 'audio', durationMs: -4 }] }])).toBe(4 + 3000);
  expect(estimateMessageTokens([{ role: 'user', parts: [{ type: 'audio', durationMs: 1 }] }])).toBe(4 + 300);
  expect(estimateMessageTokens([{ role: 'user', parts: [{ type: 'video', durationMs: 800_000 }] }])).toBe(4 + 200_000);
  expect(estimateMessageTokens([
    { role: 'user', parts: [audio] },
    { role: 'assistant', parts: [{ type: 'video' }] },
  ])).toBe(4 + 320 + 4 + 10_000);
  expect(estimateMessageTokens([{ role: 'user', parts: [audio, { type: 'video', durationMs: 0 }] }])).toBe(4 + 320 + 10_000);
});

function media(type: 'audio' | 'video', assetId: string, durationMs?: number): MessagePart {
  const mimeType = type === 'audio' ? 'audio/wav' : 'video/mp4';
  return durationMs === undefined ? { type, assetId, mimeType } : { type, assetId, mimeType, durationMs };
}

it('renders audio and video clocks and leaves images unchanged [AC:multimodal-chat-flow#AC-9] [AC:multimodal-chat-flow#AC-5]', () => {
  expect(textSummaryFromParts([
    media('audio', 'clip', 83_000),
    media('video', 'reel', 130_000),
    media('audio', 'long', 3_661_000),
    media('audio', 'bare'),
    media('video', 'bare'),
    media('video', 'under-minute', 59_000),
    media('audio', 'under-hour', 3_599_000),
    media('video', 'hour', 3_600_000),
    { type: 'image', assetId: 'shot', mimeType: 'image/png', retentionTier: 'warm' },
    { type: 'image', assetId: 'plain', mimeType: 'image/png' },
    { type: 'image', assetId: 'cold', mimeType: 'image/png', retentionTier: 'cold' },
  ])).toBe([
    '[audio clip 01:23]',
    '[video reel 02:10]',
    '[audio long 1:01:01]',
    '[audio bare]',
    '[video bare]',
    '[video under-minute 00:59]',
    '[audio under-hour 59:59]',
    '[video hour 1:00:00]',
    '[image shot tier=warm]',
    '[image plain]',
    '[image cold tier=cold]',
  ].join('\n'));

  expect(textSummaryFromParts([media('audio', 'clip', 0)])).toBe('[audio clip]');
  expect(textSummaryFromParts([media('video', 'reel', -5)])).toBe('[video reel]');
  expect(textSummaryFromParts([media('audio', 'clip', Number.NaN)])).toBe('[audio clip]');
});
