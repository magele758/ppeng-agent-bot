import { describe, expect, it } from 'vitest';
import type { SessionMessage, SessionRecord } from '../types.js';
import { capSessionMap, prepareRichView, SESSION_CACHE_MAX } from './prepare-view.js';

describe('capSessionMap', () => {
  it('drops the oldest session id once the map passes the cap', () => {
    const map = new Map<string, { phase: string }>();
    for (let i = 0; i < SESSION_CACHE_MAX + 1; i += 1) {
      map.set(`s${i}`, { phase: 'explore' });
    }
    capSessionMap(map);
    expect(map.size).toBe(SESSION_CACHE_MAX);
    expect(map.has('s0')).toBe(false);
    expect(map.has(`s${SESSION_CACHE_MAX}`)).toBe(true);
  });
});

describe('prepareRichView contact sheet placement', () => {
  const session = {
    id: 'contact-sheet',
    metadata: { imageWarmContactAssetId: 'sheet' }
  } as SessionRecord;
  const human: SessionMessage = {
    id: 'human',
    sessionId: session.id,
    role: 'user',
    parts: [{ type: 'text', text: 'Compare these screenshots' }],
    createdAt: '2026-12-16T00:00:00.000Z'
  };
  const ports = { getImageAsset: () => ({ mimeType: 'image/png', retentionTier: 'warm' }) };

  it('inserts the contact sheet before the sole user message at index zero [AC:bot-multiimage-flow-fixes#AC-5]', () => {
    const [contact, latest] = prepareRichView(session, [human], ports);

    expect(contact?.parts).toContainEqual(expect.objectContaining({ type: 'image', assetId: 'sheet' }));
    expect(latest).toEqual(human);
  });

  it('keeps the contact sheet before the human input when tool screenshots follow it [AC:bot-multiimage-flow-fixes#AC-5]', () => {
    const observation: SessionMessage = {
      ...human,
      id: 'observation',
      key: 'tool-media-observation:shot-2',
      parts: [{ type: 'image', assetId: 'shot-2', mimeType: 'image/png' }]
    };

    const [contact, latest, toolMedia] = prepareRichView(session, [human, observation], ports);

    expect(contact?.parts).toContainEqual(expect.objectContaining({ type: 'image', assetId: 'sheet' }));
    expect(latest).toEqual(human);
    expect(toolMedia?.id).toBe(observation.id);
  });
});
