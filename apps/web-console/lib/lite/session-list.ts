import { pendingApprovals } from '../approvals.ts';
import { parseBotModelOverride } from '../bot-model.ts';
import { visibleBotRoster } from '../bots.ts';
import {
  catalogNeedsSetup,
  catalogToPickerOptions,
  parseSessionModelRef,
  resolvePickerModelRef,
  type ModelProvidersResponse,
  type ModelRef,
} from '../model-providers.ts';
import { sessionActivityAt, sessionDateBucket } from '../session-groups.ts';
import type { ApprovalItem, BotInfo, SessionSummary } from '../types.ts';
import type { LiteDateGroupKey, LiteModelCatalogState, LiteSessionGroup } from './types.ts';

/**
 * Matches daemon's default 2,000,000-byte JSON body cap on
 * POST /api/sessions/:id/images/ingest-base64 (4/3 base64 inflation + JSON wrapper).
 */
export const LITE_MAX_IMAGE_BYTES = 1_400_000;
export const LITE_MAX_IMAGE_BASE64_CHARS = Math.ceil(LITE_MAX_IMAGE_BYTES / 3) * 4;
export const LITE_MAX_IMAGES_PER_MESSAGE = 8;
/** Stream upload reaches the daemon image cap (RAW_AGENT_IMAGE_MAX_BYTES default). */
export const LITE_STREAM_IMAGE_MAX_BYTES = 12_000_000;

/** Exact MIME set accepted by packages/core/src/image-assets.ts and apps/daemon/src/session-image.ts. */
export const LITE_ALLOWED_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type LiteAllowedImageMime = (typeof LITE_ALLOWED_IMAGE_MIMES)[number];

export const LITE_IMAGE_ACCEPT = LITE_ALLOWED_IMAGE_MIMES.join(',');

const ALLOWED_IMAGE_MIME_SET = new Set<string>(LITE_ALLOWED_IMAGE_MIMES);

const DATE_GROUPS: readonly LiteDateGroupKey[] = ['today', 'week', 'earlier'];
const RECENT_DATE_BUCKETS = new Set(['yesterday', 'week']);

function sessionsByActivity(sessions: readonly SessionSummary[]) {
  return sessions
    .map((session) => ({
      session,
      at: sessionActivityAt(session) ?? sessionActivityAt({ createdAt: session.createdAt }),
    }))
    .sort((left, right) => (right.at ?? -Infinity) - (left.at ?? -Infinity));
}

export function sortSessionsNewest(sessions: readonly SessionSummary[]): SessionSummary[] {
  return sessionsByActivity(sessions).map(({ session }) => session);
}

function matchesSessionSearch(session: SessionSummary, needle: string): boolean {
  return session.title.toLowerCase().includes(needle) || session.id.toLowerCase().includes(needle);
}

export function filterLiteSessions(
  sessions: readonly SessionSummary[],
  query: string,
  botCanonicalIds?: ReadonlySet<string>,
): SessionSummary[] {
  const needle = query.trim().toLowerCase();
  return sessions.filter((session) =>
    (session.mode === 'chat' || session.mode === 'task')
    && !botCanonicalIds?.has(session.id)
    && matchesSessionSearch(session, needle),
  );
}

function liteDateGroup(at: number | null, nowMs: number, nextDay: number): LiteDateGroupKey {
  if (at === null) return 'earlier';
  const bucket = sessionDateBucket(at, nowMs);
  if (bucket === 'today') return at < nextDay ? 'today' : 'earlier';
  return RECENT_DATE_BUCKETS.has(bucket) ? 'week' : 'earlier';
}

export function groupSessionsByDate(sessions: readonly SessionSummary[], nowMs = Date.now()): LiteSessionGroup[] {
  const nextDay = new Date(nowMs).setHours(24, 0, 0, 0);
  const grouped: Record<LiteDateGroupKey, SessionSummary[]> = { today: [], week: [], earlier: [] };
  for (const { session, at } of sessionsByActivity(sessions)) {
    grouped[liteDateGroup(at, nowMs, nextDay)].push(session);
  }
  return DATE_GROUPS.flatMap((key) => grouped[key].length ? [{ key, sessions: grouped[key] }] : []);
}

function botActivityAt(bot: BotInfo): number {
  return sessionActivityAt({ updatedAt: bot.updatedAt }) ?? -Infinity;
}

export function visibleLiteBots(bots: readonly BotInfo[]): BotInfo[] {
  return visibleBotRoster(bots).sort((left, right) => botActivityAt(right) - botActivityAt(left));
}

function sessionPickerRef(metadata: Record<string, unknown> | undefined): ModelRef | null | undefined {
  const botPin = parseBotModelOverride(metadata);
  if (botPin || metadata?.canonicalBotChat === true) return botPin;
  return parseSessionModelRef(metadata);
}

export function deriveModelCatalogState(
  data: ModelProvidersResponse | null,
  sessionMetadata?: Record<string, unknown>,
): LiteModelCatalogState {
  const options = catalogToPickerOptions(data);
  return {
    loaded: data !== null,
    needsSetup: catalogNeedsSetup(data),
    options,
    effectiveRef: data?.effective.defaultRef ?? null,
    selectedRef: resolvePickerModelRef(options, sessionPickerRef(sessionMetadata), data?.catalog.defaultRef),
    raw: data,
  };
}

export function filterSessionPendingApprovals(
  approvals: readonly ApprovalItem[],
  sessionId: string | null,
): ApprovalItem[] {
  if (sessionId === null) return [];
  return pendingApprovals(approvals).filter(approval => approval.sessionId === sessionId);
}

export function fileDataUrlToBase64(dataUrl: string): string {
  return dataUrl.replace(/^data:[^,]*;base64,/i, '');
}

export function normalizeLiteImageMime(mime: string): LiteAllowedImageMime | null {
  const head = mime.toLowerCase().split(';')[0].trim();
  if (!ALLOWED_IMAGE_MIME_SET.has(head)) return null;
  return head as LiteAllowedImageMime;
}

export function isAllowedLiteImageMime(mime: string): boolean {
  return normalizeLiteImageMime(mime) !== null;
}

export function isLiteImageWithinBytes(sizeBytes: number): boolean {
  return sizeBytes >= 0 && sizeBytes <= LITE_MAX_IMAGE_BYTES;
}

export function isLiteImageBase64WithinLimit(dataBase64: string): boolean {
  return dataBase64.length <= LITE_MAX_IMAGE_BASE64_CHARS;
}
