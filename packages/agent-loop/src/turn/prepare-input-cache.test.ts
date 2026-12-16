import { describe, expect, it, vi } from 'vitest';
import { estimateMessageTokens } from '../model/token-estimate.js';
import type { ImagePart, SessionMessage, SessionRecord } from '../types.js';
import { applyMemoryAppendixToMessages, prepareTurnInput } from './prepare-turn-input.js';
import { prepareRichView } from './prepare-view.js';

function message(sessionId: string, text: string, seq: number): SessionMessage {
  return {
    id: `${sessionId}-${seq}`,
    sessionId,
    role: 'user',
    parts: [{ type: 'text', text }],
    createdAt: '2026-10-28T00:00:00.000Z',
    seq
  };
}

function cacheFixture(sessionId: string, folded: SessionMessage[]) {
  const session = {
    id: sessionId,
    summary: '',
    metadata: {},
    updatedAt: '2026-10-28T00:00:00.000Z'
  } as SessionRecord;
  return {
    session,
    store: {
      getSession: () => session,
      foldMessages: () => folded,
      appendMessage: () => folded[0]!
    },
    autoCompact: async () => undefined,
    claimNextStep: () => []
  };
}

describe('prepare input cache', () => {
  it('does not rebuild the view or memory appendix when the fold is unchanged [AC:loop-prefix-cache#AC-5]', async () => {
    const sessionId = 'prepare-cache-stable';
    const traces: string[] = [];
    let views = 0;
    let appendices = 0;
    const session = {
      id: sessionId,
      summary: '',
      updatedAt: '2026-10-28T00:00:00.000Z'
    } as SessionRecord;
    const folded = [message(sessionId, 'same', 1), message(sessionId, 'tail', 2)];
    const deps = {
      store: {
        getSession: () => session,
        foldMessages: () => folded,
        appendMessage: () => folded[0]!
      },
      autoCompact: async () => undefined,
      claimNextStep: () => [],
      prepareView: async (_session: SessionRecord, messages: SessionMessage[]) => {
        views += 1;
        return messages;
      },
      buildAppendix: async () => {
        appendices += 1;
        return 'appendix';
      },
      emitTrace: (_id: string, event: { payload: { phase?: string } }) => {
        if (event.payload.phase) traces.push(event.payload.phase);
      }
    };

    const first = await prepareTurnInput(sessionId, deps);
    const second = await prepareTurnInput(sessionId, deps);

    expect(first.messages.at(-1)?.parts.some((part) => part.type === 'text' && part.text.includes('appendix'))).toBe(true);
    expect(second.messages.at(-1)?.parts.some((part) => part.type === 'text' && part.text.includes('appendix'))).toBe(true);
    expect(views).toBe(1);
    expect(appendices).toBe(1);
    expect(traces.filter((phase) => phase === 'prepare_view')).toEqual(['prepare_view']);
    expect(traces.filter((phase) => phase === 'memory_appendix')).toEqual(['memory_appendix']);
    expect(traces.filter((phase) => phase === 'fold_messages')).toHaveLength(2);
  });

  it('keeps the memory appendix after a skipAppendix overflow retry [AC:agent-loop-overflow-resilience#AC-3]', async () => {
    const sessionId = 'prepare-cache-overflow-scope';
    let appendices = 0;
    const session = {
      id: sessionId,
      summary: '',
      updatedAt: '2026-10-28T00:00:00.000Z'
    } as SessionRecord;
    const folded = [message(sessionId, 'same', 1), message(sessionId, 'tail', 2)];
    const store = {
      getSession: () => session,
      foldMessages: () => folded,
      appendMessage: () => folded[0]!
    };
    const normal = {
      store,
      autoCompact: async () => undefined,
      claimNextStep: () => [],
      prepareView: async (_session: SessionRecord, messages: SessionMessage[]) => messages,
      appendixCacheScope: 'normal',
      buildAppendix: async () => {
        appendices += 1;
        return 'durable memory';
      }
    };
    const includesMemory = (messages: SessionMessage[]) =>
      messages.some((item) =>
        item.parts.some((part) => part.type === 'text' && part.text.includes('durable memory'))
      );

    const first = await prepareTurnInput(sessionId, normal);
    const skipped = await prepareTurnInput(sessionId, {
      store,
      autoCompact: async () => undefined,
      claimNextStep: () => [],
      prepareView: async (_session: SessionRecord, messages: SessionMessage[]) => messages,
      appendixCacheScope: 'skip',
      skipCache: true,
      buildAppendix: async () => ''
    });
    const again = await prepareTurnInput(sessionId, normal);

    expect(includesMemory(first.messages)).toBe(true);
    expect(includesMemory(skipped.messages)).toBe(false);
    expect(includesMemory(again.messages)).toBe(true);
    expect(appendices).toBe(1);
  });

  it('rebuilds the view and appendix when the image tier or contact sheet changes [AC:bot-multiimage-flow-fixes#AC-6]', async () => {
    const sessionId = 'prepare-cache-image-tier';
    const uploaded = message(sessionId, 'Compare the screenshot', 1);
    uploaded.parts.push({ type: 'image', assetId: 'screenshot', mimeType: 'image/png' });
    const deps = cacheFixture(sessionId, [uploaded]);
    deps.session.metadata.imageWarmContactAssetId = 'sheet-1';
    let tier = 'hot';
    const prepareView = vi.fn(async (session: SessionRecord, messages: SessionMessage[]) =>
      prepareRichView(session, messages, {
        getImageAsset: (assetId) => ({
          mimeType: 'image/png',
          retentionTier: assetId === 'screenshot' ? tier : 'warm'
        })
      })
    );
    const buildAppendix = vi.fn(() => 'image memory');
    const cacheDeps = {
      ...deps,
      prepareView,
      buildAppendix,
      viewCacheTag: (session: SessionRecord) => `${tier}:${session.metadata.imageWarmContactAssetId}`
    };

    const hot = await prepareTurnInput(sessionId, cacheDeps);
    expect(hot.viewMessages.find((item) => item.id === uploaded.id)?.parts).toContainEqual(expect.objectContaining({
      type: 'image', assetId: 'screenshot', retentionTier: 'hot'
    }));
    expect(hot.viewMessages.flatMap((item) => item.parts)).toContainEqual(expect.objectContaining({ assetId: 'sheet-1' }));
    await prepareTurnInput(sessionId, cacheDeps);
    expect(prepareView).toHaveBeenCalledTimes(1);
    expect(buildAppendix).toHaveBeenCalledTimes(1);

    tier = 'cold';
    const cold = await prepareTurnInput(sessionId, cacheDeps);
    expect(cold.viewMessages.find((item) => item.id === uploaded.id)?.parts).toContainEqual({
      type: 'text', text: '[archived image screenshot]'
    });
    expect(prepareView).toHaveBeenCalledTimes(2);
    expect(buildAppendix).toHaveBeenCalledTimes(2);

    deps.session.metadata.imageWarmContactAssetId = 'sheet-2';
    const updatedSheet = await prepareTurnInput(sessionId, cacheDeps);
    const updatedParts = updatedSheet.viewMessages.flatMap((item) => item.parts);
    expect(updatedParts).toContainEqual(expect.objectContaining({ assetId: 'sheet-2' }));
    expect(updatedParts).not.toContainEqual(expect.objectContaining({ assetId: 'sheet-1' }));
    expect(prepareView).toHaveBeenCalledTimes(3);
    expect(buildAppendix).toHaveBeenCalledTimes(3);
  });

  it('drops the cached contact sheet on the turn that clears it during compaction [AC:bot-multiimage-flow-fixes#AC-5]', async () => {
    const sessionId = 'prepare-cache-cleared-sheet';
    const folded = [message(sessionId, 'What changed?', 1)];
    const fixture = cacheFixture(sessionId, folded);
    const sheetId = 'sheet-before-compact';
    fixture.session.metadata.imageWarmContactAssetId = sheetId;
    const compacted = {
      ...fixture.session,
      summary: 'Earlier screenshots were compacted.',
      metadata: {},
      updatedAt: '2026-10-28T00:01:00.000Z'
    };
    let storedSession = fixture.session;
    const deps = {
      ...fixture,
      store: { ...fixture.store, getSession: () => storedSession },
      autoCompact: vi.fn(async () => {
        storedSession = compacted;
      }).mockResolvedValueOnce(undefined),
      applyFoldBudget: vi.fn((_session: SessionRecord, messages: SessionMessage[]) => messages),
      viewCacheTag: vi.fn((session: SessionRecord) => String(session.metadata.imageWarmContactAssetId ?? '')),
      prepareView: vi.fn(async (session: SessionRecord, messages: SessionMessage[]) =>
        prepareRichView(session, messages, {
          getImageAsset: () => ({ mimeType: 'image/png', retentionTier: 'warm' })
        })
      ),
      buildAppendix: vi.fn((_session: SessionRecord) => '')
    };
    const contactSheet = expect.objectContaining({ type: 'image', assetId: sheetId });

    const before = await prepareTurnInput(sessionId, deps);
    expect(before.messages.flatMap((item) => item.parts)).toContainEqual(contactSheet);

    const after = await prepareTurnInput(sessionId, deps);
    expect(after.messages.flatMap((item) => item.parts)).not.toContainEqual(contactSheet);
    expect(deps.applyFoldBudget).toHaveBeenLastCalledWith(compacted, folded);
    expect(deps.viewCacheTag).toHaveBeenLastCalledWith(compacted, folded);
    expect(deps.prepareView).toHaveBeenLastCalledWith(compacted, folded);
    expect(deps.buildAppendix).toHaveBeenLastCalledWith(compacted, expect.anything());

    await prepareTurnInput(sessionId, deps);
    expect(deps.prepareView).toHaveBeenCalledTimes(2);
    expect(deps.buildAppendix).toHaveBeenCalledTimes(2);
  });

  it('invalidates the cached view when only the reply excerpt changes', async () => {
    const sessionId = 'prepare-cache-reply';
    const quoted = message(sessionId, 'Follow up on this', 1);
    quoted.replyTo = { messageId: 'quoted-message', botId: 'quoted-bot', excerpt: 'A'.repeat(80) };
    const deps = {
      ...cacheFixture(sessionId, [quoted]),
      prepareView: vi.fn(async (_session: SessionRecord, messages: SessionMessage[]) => messages),
      buildAppendix: () => ''
    };

    await prepareTurnInput(sessionId, deps);
    const newExcerpt = `${'A'.repeat(39)}B${'A'.repeat(40)}`;
    quoted.replyTo = { ...quoted.replyTo, excerpt: newExcerpt };
    const updated = await prepareTurnInput(sessionId, deps);

    expect(updated.viewMessages[0]?.replyTo?.excerpt).toBe(newExcerpt);
    expect(deps.prepareView).toHaveBeenCalledTimes(2);
  });

  it('attaches memory to the human message before tagged and legacy tool observations [AC:bot-multiimage-flow-fixes#AC-6]', () => {
    const sessionId = 'prepare-appendix-observations';
    const human = message(sessionId, 'Compare these screenshots', 1);
    const tagged = { ...message(sessionId, 'Screenshot output', 2), key: 'tool-media-observation' };
    const legacy = message(sessionId, '[Tool observations: media returned by tools, not a new user instruction.]\nSecond screenshot', 3);

    const [withMemory, ...observations] = applyMemoryAppendixToMessages([human, tagged, legacy], 'durable memory');

    expect(withMemory?.parts[0]).toEqual({ type: 'text', text: expect.stringContaining('durable memory') });
    expect(human.parts).toHaveLength(1);
    expect(observations).toEqual([tagged, legacy]);
  });

  it('uses the latest tool observation for the memory appendix when there is no human input', () => {
    const sessionId = 'prepare-appendix-observations-only';
    const tagged = { ...message(sessionId, 'Screenshot output', 1), key: 'tool-media-observation' };
    const latest = { ...message(sessionId, 'Second screenshot', 2), key: 'tool-media-observation:2' };

    const [first, last] = applyMemoryAppendixToMessages([tagged, latest], 'durable memory');

    expect(first).toEqual(tagged);
    expect(last?.id).toBe(latest.id);
    expect(last?.parts[0]).toEqual({ type: 'text', text: expect.stringContaining('durable memory') });
  });

  it('charges a cold stored image like its text placeholder and a sourced image like an image [AC:bot-multiimage-flow-fixes#AC-6]', () => {
    const image: ImagePart = { type: 'image', assetId: 'asset-cold-12345678', mimeType: 'image/png' };
    const stored = { ...message('cold-estimate', '', 1), parts: [image] };
    const inline: SessionMessage = {
      ...stored,
      parts: [{ ...image, source: { type: 'url', url: 'https://example.test/screenshot.png' } }]
    };
    const placeholder = message('cold-estimate', `[archived image ${image.assetId}]`, 1);
    const options = { isColdImage: (id: string) => id === image.assetId };

    expect(estimateMessageTokens([stored], options)).toBe(13); // Four message tokens and nine text tokens.
    expect(estimateMessageTokens([stored], options)).toBe(estimateMessageTokens([placeholder]));
    expect(estimateMessageTokens([stored])).toBe(1204);
    expect(estimateMessageTokens([inline], options)).toBe(1204);
  });
});
