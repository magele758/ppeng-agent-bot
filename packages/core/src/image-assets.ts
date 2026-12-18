import { createHash } from 'node:crypto';
import { mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isToolMediaObservationMessage } from '@ppeng/agent-loop';
import type { ImageAssetRecord, ImageRetentionTier, SessionMessage, SessionRecord } from './types.js';
import { NotFoundError } from './errors.js';
import { createId, nowIso } from './id.js';
import type { SqliteStateStore } from './storage.js';
import { envInt } from './env.js';
import { fetchPinnedPublic, webFetchAllowsPrivate, type PublicFetchDeps } from './net/public-fetch.js';
import { hasRevokedSharedContext, sharedMessageVisible } from './bots/shared-context-isolation.js';
import { detectImageIntegrityError, detectIngestImageError } from './media/image-normalizer.js';

export { detectImageIntegrityError };

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function isAllowedImageMime(mime: string): boolean {
  const head = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  return ALLOWED_IMAGE_MIMES.has(head);
}

export function extensionForMime(mime: string): string {
  const base = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  if (base === 'image/png') return 'png';
  if (base === 'image/jpeg') return 'jpg';
  if (base === 'image/webp') return 'webp';
  if (base === 'image/gif') return 'gif';
  return 'bin';
}

export interface IngestImageInput {
  sessionId: string;
  buffer: Buffer;
  mimeType: string;
  sourceType: 'upload' | 'url' | 'derived';
  sourceUrl?: string;
  derivedFromIds?: string[];
  kind?: 'original' | 'contact_sheet';
  retentionTier?: ImageRetentionTier;
  /** When true, require the session row to exist before and after writing to disk. */
  requireSession?: boolean;
}

/** Guarantees lastAccessAt strictly advances so concurrent sweeps detect every access. */
export function nextImageAccessIso(previous?: string): string {
  const nowMs = Date.now();
  const prevMs = previous ? Date.parse(previous) : Number.NaN;
  const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
  return new Date(nextMs).toISOString();
}

async function cleanupOrphanImageFile(stateDir: string, sessionId: string, abs: string): Promise<void> {
  await unlink(abs).catch(() => undefined);
  await rmdir(join(stateDir, 'images', sessionId)).catch(() => undefined);
}

/** Persist bytes under stateDir and insert image_assets row. */
export async function ingestImageAsset(
  store: SqliteStateStore,
  stateDir: string,
  input: IngestImageInput
): Promise<ImageAssetRecord> {
  const hadSession = Boolean(store.getSession(input.sessionId));
  if (input.requireSession && !hadSession) {
    throw new NotFoundError('Session', input.sessionId);
  }
  const mime = input.mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  if (!isAllowedImageMime(mime)) {
    throw new Error(`Unsupported image mime: ${input.mimeType}`);
  }
  const integrityError = detectIngestImageError(input.buffer, mime);
  if (integrityError) throw new Error(integrityError.message);
  const maxBytes = envInt(process.env, 'RAW_AGENT_IMAGE_MAX_BYTES', 12_000_000);
  if (input.buffer.length > maxBytes) {
    throw new Error(`Image exceeds limit of ${maxBytes} bytes`);
  }

  const sha256 = createHash('sha256').update(input.buffer).digest('hex');
  // Non-derived uploads never share an evictable `derived` frame asset row.
  const existing = store
    .listImageAssetsForSession(input.sessionId)
    .find(
      (a) =>
        a.sha256 === sha256
        && a.kind === (input.kind ?? 'original')
        && (input.sourceType === 'derived' || a.sourceType !== 'derived')
    );
  if (existing && (input.kind ?? 'original') === 'original') {
    await touchImageAccess(store, existing.id);
    return store.getImageAsset(existing.id) ?? existing;
  }

  const id = createId('img');
  const ext = extensionForMime(mime);
  const rel = join('images', input.sessionId, `${id}.${ext}`);
  const abs = join(stateDir, rel);
  await mkdir(join(stateDir, 'images', input.sessionId), { recursive: true });
  await writeFile(abs, input.buffer);

  if ((input.requireSession || hadSession) && !store.getSession(input.sessionId)) {
    await cleanupOrphanImageFile(stateDir, input.sessionId, abs);
    throw new NotFoundError('Session', input.sessionId);
  }

  const now = nowIso();
  const asset: ImageAssetRecord = {
    id,
    sessionId: input.sessionId,
    sha256,
    mimeType: mime,
    sourceType: input.sourceType,
    sourceUrl: input.sourceUrl,
    localRelPath: rel.split(/[/\\]/).join('/'),
    sizeBytes: input.buffer.length,
    derivedFromIds: input.derivedFromIds ?? [],
    retentionTier: input.retentionTier ?? 'hot',
    kind: input.kind ?? 'original',
    lastAccessAt: now,
    createdAt: now
  };
  try {
    return store.createImageAsset(asset);
  } catch (err) {
    await cleanupOrphanImageFile(stateDir, input.sessionId, abs);
    throw err;
  }
}

export async function readImageBuffer(store: SqliteStateStore, stateDir: string, assetId: string): Promise<Buffer> {
  const asset = store.getImageAsset(assetId);
  if (!asset) {
    throw new Error(`Image asset ${assetId} not found`);
  }
  const abs = join(stateDir, asset.localRelPath);
  return readFile(abs);
}

export async function imageBufferToDataUrl(store: SqliteStateStore, stateDir: string, assetId: string): Promise<string> {
  const asset = store.getImageAsset(assetId);
  if (!asset) {
    return '';
  }
  const buf = await readImageBuffer(store, stateDir, assetId);
  const b64 = buf.toString('base64');
  return `data:${asset.mimeType};base64,${b64}`;
}

export async function touchImageAccess(store: SqliteStateStore, assetId: string): Promise<void> {
  store.transaction(() => {
    const a = store.getImageAsset(assetId);
    if (!a) return;
    store.updateImageAsset(assetId, { lastAccessAt: nextImageAccessIso(a.lastAccessAt) });
  });
}

/** Atomically promote an image asset back to hot with a strictly monotonic lastAccessAt. */
export function reopenImageAsset(
  store: SqliteStateStore,
  sessionId: string,
  assetId: string
): ImageAssetRecord | undefined {
  return store.transaction(() => {
    const latest = store.getImageAsset(assetId);
    if (latest?.sessionId !== sessionId) return undefined;
    return store.updateImageAsset(assetId, {
      retentionTier: 'hot',
      lastAccessAt: nextImageAccessIso(latest.lastAccessAt)
    });
  });
}

export async function fetchImageFromUrl(
  url: string,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
  deps?: PublicFetchDeps
): Promise<{ buffer: Buffer; mimeType: string }> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetchPinnedPublic(url, {
      signal: ctrl.signal,
      allowPrivateHosts: deps?.allowPrivateHosts ?? webFetchAllowsPrivate(),
      allowProxyFakeIp: deps?.allowProxyFakeIp,
      localFakeIpInterfaces: deps?.localFakeIpInterfaces,
      resolveHost: deps?.resolveHost,
      request: deps?.request,
      maxRedirects: deps?.maxRedirects,
      dnsTimeoutMs: deps?.dnsTimeoutMs,
      connectTimeoutMs: deps?.connectTimeoutMs
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Fetch image failed ${res.status}`);
    }
    const ct = res.headers.get('content-type')?.split(';')[0]?.trim() ?? 'application/octet-stream';
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Downloaded image exceeds ${maxBytes} bytes`);
    }
    let mime = ct;
    if (!isAllowedImageMime(mime)) {
      if (buf[0] === 0x89 && buf[1] === 0x50) mime = 'image/png';
      else if (buf[0] === 0xff && buf[1] === 0xd8) mime = 'image/jpeg';
      else if (buf[0] === 0x47 && buf[1] === 0x49) mime = 'image/gif';
      else if (buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42) mime = 'image/webp';
    }
    if (!isAllowedImageMime(mime)) {
      throw new Error(`URL did not return an allowed image type (got ${ct})`);
    }
    return { buffer: buf, mimeType: mime };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Lazy-load sharp. The dependency is moved to optionalDependencies so a fresh
 * `npm install` won't fail on platforms where the prebuilt binaries are
 * unavailable; we degrade gracefully (skip contact-sheet generation) instead.
 *
 * Cached after the first successful load to avoid repeating the dynamic import
 * cost; cached `null` after first failure so we don't keep re-trying.
 */
let cachedSharp: typeof import('sharp') | null | undefined;
async function loadSharp(): Promise<typeof import('sharp') | null> {
  if (cachedSharp !== undefined) return cachedSharp;
  try {
    cachedSharp = (await import('sharp')).default as unknown as typeof import('sharp');
  } catch {
    cachedSharp = null;
  }
  return cachedSharp;
}

/** True iff sharp is installed and usable on this host. */
export async function isImageProcessingAvailable(): Promise<boolean> {
  return (await loadSharp()) !== null;
}

async function mergeContactSheet(buffers: Buffer[], gridCols: number): Promise<{ buffer: Buffer; mime: string }> {
  const sharp = await loadSharp();
  if (!sharp) {
    throw new Error(
      'image processing unavailable: `sharp` failed to load. Install it explicitly with `npm install sharp` if you need contact-sheet retention.'
    );
  }
  if (buffers.length === 0) {
    throw new Error('No images for contact sheet');
  }
  const thumbs = await Promise.all(
    buffers.map(async (b) => {
      return sharp(b)
        .resize(320, 320, { fit: 'inside', withoutEnlargement: true })
        .png()
        .toBuffer();
    })
  );
  const metas = await Promise.all(thumbs.map((t) => sharp(t).metadata()));
  const cellW = Math.max(...metas.map((m) => m.width ?? 1));
  const cellH = Math.max(...metas.map((m) => m.height ?? 1));
  const cols = Math.min(gridCols, thumbs.length);
  const rows = Math.ceil(thumbs.length / cols);
  const composites: Array<{ input: Buffer; top: number; left: number }> = [];
  for (let i = 0; i < thumbs.length; i += 1) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    const meta = metas[i]!;
    const w = meta.width ?? cellW;
    const h = meta.height ?? cellH;
    const left = col * cellW + Math.floor((cellW - w) / 2);
    const top = row * cellH + Math.floor((cellH - h) / 2);
    const thumb = thumbs[i]!;
    composites.push({ input: thumb, left, top });
  }
  const width = cols * cellW;
  const height = rows * cellH;
  const out = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 32, g: 32, b: 40, alpha: 1 }
    }
  })
    .composite(composites)
    .png()
    .toBuffer();
  return { buffer: out, mime: 'image/png' };
}

export interface KeyframePickContext {
  assetIds: string[];
  /** Short text from neighbouring user messages for ranking. */
  hints: string[];
}

/** Ask text model which asset ids to keep in contact sheet (JSON only). */
export async function pickKeyframesViaModel(input: {
  baseUrl: string;
  apiKey: string;
  model: string;
  candidates: KeyframePickContext;
  maxPick: number;
  signal?: AbortSignal;
}): Promise<string[]> {
  const { baseUrl, apiKey, model, candidates, maxPick, signal } = input;
  const payload = {
    model,
    messages: [
      {
        role: 'system',
        content:
          `You select up to ${maxPick} most important screenshot asset ids for a contact sheet. Reply ONLY JSON: {"keep":["id1",...]} with ids from the candidate list, ordered by time relevance.`
      },
      {
        role: 'user',
        content: JSON.stringify({
          candidates: candidates.assetIds,
          hints: candidates.hints.slice(0, 20)
        })
      }
    ],
    temperature: 0.2
  };
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload),
    signal
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Keyframe picker failed ${res.status}: ${text.slice(0, 200)}`);
  }
  const parsed = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
  const content = parsed.choices?.[0]?.message?.content?.trim() ?? '';
  try {
    const j = JSON.parse(content) as { keep?: string[] };
    const keep = Array.isArray(j.keep) ? j.keep.map(String) : [];
    return keep.filter((id) => candidates.assetIds.includes(id)).slice(0, maxPick);
  } catch {
    return candidates.assetIds.slice(0, maxPick);
  }
}

/** Heuristic: evenly sample from oldest extras. */
function heuristicKeyframes(ids: string[], maxPick: number): string[] {
  if (ids.length <= maxPick) return ids;
  const step = Math.max(1, Math.floor(ids.length / maxPick));
  const out: string[] = [];
  for (let i = 0; i < ids.length && out.length < maxPick; i += step) {
    out.push(ids[i]!);
  }
  return out.slice(0, maxPick);
}

type ImageCarrier = {
  parts?: ReadonlyArray<{ type: string; assetId?: string; attachmentRefs?: ReadonlyArray<{ id: string }> }>;
};

/** Direct ImagePart ids plus attachmentRefs linked to image assets. */
export function messageImageAssetIds(store: SqliteStateStore, message: ImageCarrier | undefined): string[] {
  const ids: string[] = [];
  for (const part of message?.parts ?? []) {
    if (part.type === 'image' && part.assetId) ids.push(part.assetId);
    if (part.type !== 'text') continue;
    for (const ref of part.attachmentRefs ?? []) {
      const linked = store.getAttachment(ref.id)?.imageAssetId;
      if (linked) ids.push(linked);
    }
  }
  return ids;
}

function addImageIds(store: SqliteStateStore, message: ImageCarrier | undefined, into: Set<string>): void {
  for (const id of messageImageAssetIds(store, message)) into.add(id);
}

/** Last real user turn, else the last user row when the fold is only tool observations. */
function latestHumanUserIndex(folded: readonly SessionMessage[]): number {
  for (let index = folded.length - 1; index >= 0; index -= 1) {
    const message = folded[index];
    if (message?.role === 'user' && !isToolMediaObservationMessage(message)) return index;
  }
  for (let index = folded.length - 1; index >= 0; index -= 1) {
    if (folded[index]?.role === 'user') return index;
  }
  return -1;
}

/** Image ids on the latest human user message plus tool-media observations appended after it. */
function currentTurnImageIds(store: SqliteStateStore, sessionId: string): Set<string> {
  const folded = store.foldMessages(sessionId);
  const anchor = latestHumanUserIndex(folded);
  if (anchor < 0) return new Set();
  const ids = new Set<string>();
  addImageIds(store, folded[anchor], ids);
  for (let index = anchor + 1; index < folded.length; index += 1) {
    const message = folded[index];
    if (!message || !isToolMediaObservationMessage(message)) continue;
    addImageIds(store, message, ids);
  }
  return ids;
}

function forkedSourceMessageIds(session: SessionRecord): Set<string> {
  const raw = session.metadata?.concurrentBotForks;
  const ids = new Set<string>();
  if (!Array.isArray(raw)) return ids;
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const sourceMessageId = (row as { sourceMessageId?: unknown }).sourceMessageId;
    if (typeof sourceMessageId === 'string') ids.add(sourceMessageId);
  }
  return ids;
}

function messageKeptForRetention(
  store: SqliteStateStore,
  session: SessionRecord,
  message: SessionMessage,
  foldedIds: ReadonlySet<string>,
  forks: ReadonlySet<string>
): boolean {
  return foldedIds.has(message.id) && sharedMessageVisible(store, session.id, message) && !forks.has(message.id);
}

/**
 * Ids that show up only on revoked, concurrently forked, or folded-out messages.
 * Assets never referenced by a message stay out of this set so direct ingests still sweep.
 */
function excludedRetentionImageIds(store: SqliteStateStore, session: SessionRecord): Set<string> {
  const foldedIds = new Set(store.foldMessages(session.id).map((message) => message.id));
  const forks = forkedSourceMessageIds(session);
  const active = new Set<string>();
  const parked = new Set<string>();
  for (const message of store.listMessages(session.id)) {
    const bucket = messageKeptForRetention(store, session, message, foldedIds, forks) ? active : parked;
    addImageIds(store, message, bucket);
  }
  const excluded = new Set<string>();
  for (const id of parked) {
    if (!active.has(id)) excluded.add(id);
  }
  return excluded;
}

/** LRU key for demotion ordering: recently reopened images stay hot ahead of stale ones. */
function recencyKey(asset: ImageAssetRecord): string {
  return asset.lastAccessAt ?? asset.createdAt;
}

/** True when a candidate selected before async contact-sheet encoding has not been re-accessed, re-protected, or excluded. */
function isStillDemotable(
  store: SqliteStateStore,
  protectedNow: ReadonlySet<string>,
  excludedNow: ReadonlySet<string>,
  candidate: ImageAssetRecord
): boolean {
  if (protectedNow.has(candidate.id) || excludedNow.has(candidate.id)) return false;
  const current = store.getImageAsset(candidate.id);
  return current?.retentionTier === 'hot' && current.lastAccessAt === candidate.lastAccessAt;
}

function stillDemotableExtras(
  store: SqliteStateStore,
  session: SessionRecord,
  extras: ImageAssetRecord[],
  excludedNow: ReadonlySet<string> = excludedRetentionImageIds(store, session)
): ImageAssetRecord[] {
  const protectedNow = currentTurnImageIds(store, session.id);
  return extras.filter((ex) => isStillDemotable(store, protectedNow, excludedNow, ex));
}

/** Oldest hot originals beyond the limit, never touching the protected (current turn) set. */
function selectDemotable(
  originals: ImageAssetRecord[],
  protectedIds: Set<string>,
  hotLimit: number
): ImageAssetRecord[] {
  const excess = Math.max(0, originals.length - hotLimit);
  return originals.filter((a) => !protectedIds.has(a.id)).slice(0, excess);
}

async function pickKeyframeIds(
  extras: ImageAssetRecord[],
  session: SessionRecord,
  limit: number,
  signal?: AbortSignal
): Promise<string[]> {
  const ids = extras.map((e) => e.id);
  const baseUrl = process.env.RAW_AGENT_BASE_URL ?? '';
  const apiKey = process.env.RAW_AGENT_API_KEY ?? '';
  const model = process.env.RAW_AGENT_MODEL_NAME ?? '';
  const useModel = process.env.RAW_AGENT_IMAGE_KEYFRAME_MODEL !== '0' && baseUrl && apiKey && model;
  if (!useModel) return heuristicKeyframes(ids, limit);
  try {
    const hints = [`Session ${session.title}`, ...extras.map((e) => e.sourceUrl ?? e.id)];
    const picked = await pickKeyframesViaModel({
      baseUrl,
      apiKey,
      model,
      candidates: { assetIds: ids, hints },
      maxPick: limit,
      signal
    });
    return picked.length ? picked : ids.slice(0, limit);
  } catch {
    return heuristicKeyframes(ids, limit);
  }
}

async function readPickedBuffers(store: SqliteStateStore, stateDir: string, ids: string[]): Promise<Buffer[]> {
  const buffers: Buffer[] = [];
  for (const id of ids) {
    try {
      buffers.push(await readImageBuffer(store, stateDir, id));
    } catch {
      /* skip missing */
    }
  }
  return buffers;
}

async function encodeSheet(
  params: { store: SqliteStateStore; stateDir: string; session: SessionRecord; signal?: AbortSignal },
  candidates: ImageAssetRecord[],
  limit: number,
  gridCols: number
): Promise<{ buffer: Buffer; mime: string; pickedIds: string[] } | null> {
  const pickedIds = await pickKeyframeIds(candidates, params.session, limit, params.signal);
  const buffers = await readPickedBuffers(params.store, params.stateDir, pickedIds);
  if (buffers.length === 0) return null;
  const { buffer, mime } = await mergeContactSheet(buffers, gridCols);
  return { buffer, mime, pickedIds };
}

type DemotionParams = {
  store: SqliteStateStore;
  stateDir: string;
  session: SessionRecord;
  signal?: AbortSignal;
};

type EncodedContactSheet = {
  buffer: Buffer;
  mime: string;
  pickedIds: string[];
};

function anyExcluded(
  excluded: ReadonlySet<string>,
  demotable: readonly ImageAssetRecord[],
  pickedIds: readonly string[]
): boolean {
  return demotable.some((ex) => excluded.has(ex.id)) || pickedIds.some((id) => excluded.has(id));
}

function narrowDemotableAfterEncode(
  store: SqliteStateStore,
  sessionId: string,
  extras: ImageAssetRecord[],
  pickedIds: readonly string[]
): ImageAssetRecord[] | undefined {
  const current = store.getSession(sessionId);
  if (!current) return undefined;
  const excluded = excludedRetentionImageIds(store, current);
  if (anyExcluded(excluded, extras, pickedIds)) return undefined;
  const demotable = stillDemotableExtras(store, current, extras, excluded);
  return demotable.length > 0 ? demotable : undefined;
}

function canIngestDemotion(
  store: SqliteStateStore,
  sessionId: string,
  demotable: ImageAssetRecord[],
  pickedIds: readonly string[]
): boolean {
  return Boolean(resolveCommitDemotion(store, sessionId, demotable, pickedIds));
}

async function prepareDemotionEncode(
  params: DemotionParams,
  extras: ImageAssetRecord[],
  limit: number,
  gridCols: number
): Promise<{ encoded: EncodedContactSheet; demotable: ImageAssetRecord[] } | undefined> {
  let encoded = await encodeSheet(params, extras, limit, gridCols);
  if (!encoded) return undefined;
  const demotable = narrowDemotableAfterEncode(params.store, params.session.id, extras, encoded.pickedIds);
  if (!demotable) return undefined;
  if (demotable.length < extras.length) {
    encoded = await encodeSheet(params, demotable, limit, gridCols);
    if (!encoded) return undefined;
  }
  if (!canIngestDemotion(params.store, params.session.id, demotable, encoded.pickedIds)) return undefined;
  return { encoded, demotable };
}

async function ingestContactSheet(
  store: SqliteStateStore,
  stateDir: string,
  sessionId: string,
  encoded: EncodedContactSheet
): Promise<ImageAssetRecord | undefined> {
  try {
    return await ingestImageAsset(store, stateDir, {
      sessionId,
      buffer: encoded.buffer,
      mimeType: encoded.mime,
      sourceType: 'derived',
      derivedFromIds: encoded.pickedIds,
      kind: 'contact_sheet',
      retentionTier: 'warm',
      requireSession: true
    });
  } catch (err) {
    if (err instanceof NotFoundError) return undefined;
    throw err;
  }
}

function resolveCommitDemotion(
  store: SqliteStateStore,
  sessionId: string,
  demotable: ImageAssetRecord[],
  pickedIds: readonly string[]
): { latest: SessionRecord; finalDemotable: ImageAssetRecord[] } | undefined {
  const latest = store.getSession(sessionId);
  if (!latest) return undefined;
  const excludedNow = excludedRetentionImageIds(store, latest);
  if (anyExcluded(excludedNow, demotable, pickedIds)) return undefined;
  const finalDemotable = stillDemotableExtras(store, latest, demotable, excludedNow);
  if (finalDemotable.length !== demotable.length) return undefined;
  return { latest, finalDemotable };
}

async function demoteToContactSheet(
  params: DemotionParams,
  extras: ImageAssetRecord[]
): Promise<{ contactAsset?: ImageAssetRecord; summaryNote?: string }> {
  const { store, stateDir, session } = params;
  const limit = envInt(process.env, 'RAW_AGENT_IMAGE_WARM_KEYFRAME_LIMIT', 4);
  const gridCols = envInt(process.env, 'RAW_AGENT_IMAGE_CONTACT_SHEET_GRID', 2);
  const prepared = await prepareDemotionEncode(params, extras, limit, gridCols);
  if (!prepared) return {};
  const contact = await ingestContactSheet(store, stateDir, session.id, prepared.encoded);
  if (!contact) return {};
  // Re-check synchronously after the final await so a concurrent reopen, exclusion, or session delete never clobbers state.
  const commit = resolveCommitDemotion(store, session.id, prepared.demotable, prepared.encoded.pickedIds);
  if (!commit) {
    store.deleteImageAsset(contact.id);
    await cleanupOrphanImageFile(stateDir, session.id, join(stateDir, contact.localRelPath));
    return {};
  }
  for (const ex of commit.finalDemotable) store.updateImageAsset(ex.id, { retentionTier: 'cold' });
  const summary = `Compressed ${commit.finalDemotable.length} older screenshots into contact sheet ${contact.id} (keyframes: ${prepared.encoded.pickedIds.join(', ')}).`;
  store.updateSession(session.id, {
    metadata: { ...(commit.latest.metadata ?? {}), imageWarmContactAssetId: contact.id, imageVisualSummary: summary }
  });
  markSupersededContactSheetsCold(store, session.id, contact.id);
  return { contactAsset: contact, summaryNote: summary };
}

function markSupersededContactSheetsCold(store: SqliteStateStore, sessionId: string, activeId: string): void {
  for (const asset of store.listImageAssetsForSession(sessionId)) {
    if (asset.kind !== 'contact_sheet' || asset.id === activeId || asset.retentionTier === 'cold') continue;
    store.updateImageAsset(asset.id, { retentionTier: 'cold' });
  }
}

/**
 * When hot originals exceed limit, compress OLDER ones (never the newest user turn's images)
 * into a warm contact sheet and mark them cold.
 * Updates session.metadata.imageWarmContactAssetId and returns a short summary note.
 * Without `sharp` the compression is skipped (images stay hot) and cold pruning still runs.
 */
export async function maintainImageRetention(params: {
  store: SqliteStateStore;
  stateDir: string;
  session: SessionRecord;
  signal?: AbortSignal;
}): Promise<{ contactAsset?: ImageAssetRecord; summaryNote?: string }> {
  const { store, stateDir, session } = params;
  const hotLimit = envInt(process.env, 'RAW_AGENT_IMAGE_HOT_LIMIT', 3);
  const retentionDays = envInt(process.env, 'RAW_AGENT_IMAGE_RETENTION_DAYS', 30);
  const excluded = excludedRetentionImageIds(store, session);
  const originals = store
    .listImageAssetsForSession(session.id)
    .filter((a) => a.kind === 'original' && a.retentionTier === 'hot' && !excluded.has(a.id))
    .sort((a, b) => recencyKey(a).localeCompare(recencyKey(b)) || a.createdAt.localeCompare(b.createdAt));
  const extras = selectDemotable(originals, currentTurnImageIds(store, session.id), hotLimit);
  let result: { contactAsset?: ImageAssetRecord; summaryNote?: string } = {};
  if (extras.length > 0 && (await isImageProcessingAvailable())) {
    result = await demoteToContactSheet(params, extras);
  }
  await pruneColdAssets(store, stateDir, session.id, retentionDays);
  return result;
}

function hasOtherImagePathRef(store: SqliteStateStore, assetId: string, localRelPath: string): boolean {
  try {
    const row = store.db
      .prepare(`SELECT 1 FROM image_assets WHERE id != ? AND local_rel_path = ? LIMIT 1`)
      .get(assetId, localRelPath);
    return Boolean(row);
  } catch {
    return false;
  }
}

function activeWarmContactId(store: SqliteStateStore, sessionId: string): string | undefined {
  const warmId = store.getSession(sessionId)?.metadata?.imageWarmContactAssetId;
  return typeof warmId === 'string' ? warmId : undefined;
}

function isExpiredColdOriginal(asset: ImageAssetRecord, cutoff: string): boolean {
  return asset.retentionTier === 'cold' && asset.createdAt < cutoff && asset.kind !== 'contact_sheet';
}

function isSupersededColdSheet(asset: ImageAssetRecord, activeWarmId: string | undefined): boolean {
  return asset.kind === 'contact_sheet' && asset.retentionTier === 'cold' && asset.id !== activeWarmId;
}

async function unlinkColdAssetFile(store: SqliteStateStore, stateDir: string, asset: ImageAssetRecord): Promise<void> {
  if (hasOtherImagePathRef(store, asset.id, asset.localRelPath)) return;
  try {
    await unlink(join(stateDir, asset.localRelPath));
  } catch {
    /* ignore */
  }
}

async function pruneColdAssets(
  store: SqliteStateStore,
  stateDir: string,
  sessionId: string,
  retentionDays: number
): Promise<void> {
  const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
  const activeWarmId = activeWarmContactId(store, sessionId);
  const doomed = store
    .listImageAssetsForSession(sessionId)
    .filter((asset) => isExpiredColdOriginal(asset, cutoff) || isSupersededColdSheet(asset, activeWarmId));
  if (doomed.length === 0) return;
  const held = new Set(store.listSentAttachments(sessionId).map((row) => row.imageAssetId));
  for (const asset of doomed) {
    if (asset.kind !== 'contact_sheet' && held.has(asset.id)) continue;
    await unlinkColdAssetFile(store, stateDir, asset);
    store.deleteImageAsset(asset.id);
  }
}

function derivedHitsRevoked(ids: readonly string[], revoked: ReadonlySet<string> | undefined): boolean {
  if (!revoked?.size) return false;
  return ids.some((id) => revoked.has(id));
}

function foldReferencedImageIds(store: SqliteStateStore, sessionId: string): Set<string> {
  const ids = new Set<string>();
  for (const message of store.foldMessages(sessionId)) addImageIds(store, message, ids);
  return ids;
}

function derivedMissingFromFold(store: SqliteStateStore, sessionId: string, ids: readonly string[]): boolean {
  if (ids.length === 0) return false;
  const live = foldReferencedImageIds(store, sessionId);
  return ids.every((id) => !live.has(id));
}

function shouldClearWarmContact(
  store: SqliteStateStore,
  sessionId: string,
  sheet: ImageAssetRecord | undefined,
  options: { force?: boolean; revokedAssetIds?: ReadonlySet<string> } | undefined
): boolean {
  if (options?.force === true) return true;
  if (!sheet) return true;
  if (derivedHitsRevoked(sheet.derivedFromIds, options?.revokedAssetIds)) return true;
  if (sheet.derivedFromIds.length === 0) return false;
  return derivedMissingFromFold(store, sessionId, sheet.derivedFromIds);
}

/** Drop a warm contact sheet whose sources were compacted, revoked, or explicitly discarded. */
export function invalidateStaleWarmContactSheet(
  store: SqliteStateStore,
  sessionId: string,
  options?: { force?: boolean; revokedAssetIds?: ReadonlySet<string> }
): boolean {
  const session = store.getSession(sessionId);
  const warmId = session?.metadata?.imageWarmContactAssetId;
  if (!session || typeof warmId !== 'string') return false;
  const sheet = store.getImageAsset(warmId);
  if (!shouldClearWarmContact(store, sessionId, sheet, options)) return false;
  if (sheet) store.updateImageAsset(sheet.id, { retentionTier: 'cold' });
  const metadata = { ...(session.metadata ?? {}) };
  delete metadata.imageWarmContactAssetId;
  delete metadata.imageVisualSummary;
  store.updateSession(sessionId, { metadata });
  return true;
}

/** True when the asset is referenced only by messages hidden after a shared-exposure revocation. */
export function imageReferencedOnlyByRevokedExposure(
  store: SqliteStateStore,
  sessionId: string,
  assetId: string
): boolean {
  if (!hasRevokedSharedContext(store, sessionId)) return false;
  let seenRevoked = false;
  for (const message of store.listMessages(sessionId)) {
    if (!messageImageAssetIds(store, message).includes(assetId)) continue;
    if (sharedMessageVisible(store, sessionId, message)) return false;
    seenRevoked = true;
  }
  return seenRevoked;
}
