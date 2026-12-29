import type { LitePendingTextFile } from '@/lib/lite-media-draft';
import type { LitePendingImage } from '@/lib/lite/types';
import type { BotInfo } from '@/lib/types';
import { liteTargetKey, releaseLiteDrafts, type LiteDraftToken } from './lite-media-draft';

export interface LiteUnsentDraft {
  text: string;
  images: LitePendingImage[];
  textFiles: LitePendingTextFile[];
}

export interface LiteDraftStore {
  read(key: string): LiteUnsentDraft;
  write(key: string, draft: LiteUnsentDraft): void;
  clear(key: string, revoke?: boolean): void;
  migrate(fromKey: string, toKey: string): void;
  hasBlobUrl(url: string | undefined): boolean;
  releaseAll(): void;
}

const NEW_DRAFT_KEY = liteTargetKey('session', 'new');

export function emptyLiteUnsentDraft(): LiteUnsentDraft {
  return { text: '', images: [], textFiles: [] };
}

function cloneLiteUnsentDraft(draft: LiteUnsentDraft): LiteUnsentDraft {
  return {
    text: draft.text,
    images: [...draft.images],
    textFiles: [...draft.textFiles],
  };
}

export function isEmptyLiteUnsentDraft(draft: LiteUnsentDraft): boolean {
  return draft.text.length === 0 && draft.images.length === 0 && draft.textFiles.length === 0;
}

function botCanonicalSessionId(
  botId: string | null,
  bots: readonly Pick<BotInfo, 'id' | 'canonicalSessionId'>[],
): string | null {
  if (!botId) return null;
  const match = bots.find((bot) => bot.id === botId);
  return match?.canonicalSessionId || null;
}

/** Resolve one canonical draft key per Bot/session so Bot clicks and session clicks never split drafts. */
export function liteDraftKey(
  sessionId: string | null,
  botId: string | null,
  bots: readonly Pick<BotInfo, 'id' | 'canonicalSessionId'>[],
): string {
  if (sessionId) return liteTargetKey('session', sessionId);
  const canonical = botCanonicalSessionId(botId, bots);
  if (canonical) return liteTargetKey('session', canonical);
  if (botId) return liteTargetKey('bot', botId);
  return NEW_DRAFT_KEY;
}

export function shouldAdoptLiteDraft(prevKey: string, nextKey: string): boolean {
  if (prevKey !== NEW_DRAFT_KEY) return false;
  return nextKey.startsWith('session:') && nextKey !== NEW_DRAFT_KEY;
}

function isBlobUrl(url: string | undefined): url is string {
  return Boolean(url && url.startsWith('blob:'));
}

function draftHasBlobUrl(draft: LiteUnsentDraft, url: string): boolean {
  return draft.images.some((image) => image.dataUrl === url);
}

function canMigrateKeys(fromKey: string, toKey: string): boolean {
  return Boolean(fromKey) && Boolean(toKey) && fromKey !== toKey;
}

export function createLiteDraftStore(): LiteDraftStore {
  const map = new Map<string, LiteUnsentDraft>();
  return {
    read(key: string): LiteUnsentDraft {
      const saved = map.get(key);
      return saved ? cloneLiteUnsentDraft(saved) : emptyLiteUnsentDraft();
    },
    write(key: string, draft: LiteUnsentDraft): void {
      if (!key) return;
      if (isEmptyLiteUnsentDraft(draft)) {
        map.delete(key);
        return;
      }
      map.set(key, cloneLiteUnsentDraft(draft));
    },
    clear(key: string, revoke = false): void {
      const prev = map.get(key);
      map.delete(key);
      if (revoke && prev) releaseLiteDrafts(prev.images);
    },
    migrate(fromKey: string, toKey: string): void {
      if (!canMigrateKeys(fromKey, toKey)) return;
      const draft = map.get(fromKey);
      if (!draft || map.has(toKey)) return;
      map.delete(fromKey);
      map.set(toKey, draft);
    },
    hasBlobUrl(url: string | undefined): boolean {
      if (!isBlobUrl(url)) return false;
      return Array.from(map.values()).some((draft) => draftHasBlobUrl(draft, url));
    },
    releaseAll(): void {
      for (const draft of map.values()) releaseLiteDrafts(draft.images);
      map.clear();
    },
  };
}

export function readLiteDraft(store: LiteDraftStore | undefined, key: string): LiteUnsentDraft {
  if (!store) return emptyLiteUnsentDraft();
  return store.read(key);
}

export function writeLiteDraft(
  store: LiteDraftStore | undefined,
  key: string,
  draft: LiteUnsentDraft,
): void {
  if (!store) return;
  store.write(key, draft);
}

export function releaseUnstashedLiteDrafts(
  images: readonly { dataUrl?: string }[],
  store?: LiteDraftStore,
): void {
  if (!store) {
    releaseLiteDrafts(images);
    return;
  }
  releaseLiteDrafts(images.filter((image) => !store.hasBlobUrl(image.dataUrl)));
}

export function releaseUnstashedDraftToken(
  token: LiteDraftToken | null,
  store?: LiteDraftStore,
): void {
  if (!token) return;
  releaseUnstashedLiteDrafts(token.payload.images, store);
}

export function migrateNewChatDraft(
  store: LiteDraftStore,
  prevSessionId: string | null,
  nextSessionId: string,
): void {
  if (prevSessionId !== null) return;
  store.migrate(NEW_DRAFT_KEY, liteTargetKey('session', nextSessionId));
}
