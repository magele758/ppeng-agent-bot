/**
 * Distills a Context Graph v0.3 knowledge bundle into an EAKB Knowledge PR.
 * Receipts go through an optional callback so IM can append `kb_pr_submitted`
 * without a circular import. Distillation is fail-open: callers never see throws.
 */

import { createHash } from 'node:crypto';
import { createEakbProposal, type EakbClientOptions } from './client.js';
import { readEakbSettings, type EakbSettingsStore } from './settings.js';
import type {
  CreateProposalRequest,
  DistillGraphToEakbOutcome,
  EakbKnowledgeBundle,
  EakbKnowledgeBundleEvidenceRef,
  EakbKnowledgeProposal,
  EakbProposalEvidenceRef,
  EakbWritableAuthorityTier
} from './types.js';

const WRITABLE_TIERS = new Set<EakbWritableAuthorityTier>(['l1_verified_agent', 'l2_agent_draft']);
const MAX_EVIDENCE_REFS = 64;
const MAX_TITLE_CHARS = 512;
const MAX_CONTENT_CHARS = 512 * 1024;
const MAX_IDEMPOTENCY_KEY_CHARS = 128;
const DEFAULT_AUTHORITY_TIER: EakbWritableAuthorityTier = 'l1_verified_agent';

export interface BuildProposalFromKnowledgeBundleOptions {
  corpusId: string;
  title?: string;
  targetDocId?: string;
  department?: string;
  tags?: string[];
  channelId?: string;
  authorityTier?: EakbWritableAuthorityTier | string;
  idempotencyKey?: string;
  docType?: string;
}

export interface DistillGraphToEakbProposalInput
  extends Omit<BuildProposalFromKnowledgeBundleOptions, 'corpusId'> {
  corpusId?: string;
  bundle: EakbKnowledgeBundle;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  store?: Pick<EakbSettingsStore, 'getDaemonControl'>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onReceipt?: (proposal: EakbKnowledgeProposal) => void | Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function bundleGraphId(bundle: EakbKnowledgeBundle): string {
  return readString(bundle.graphId) || readString(bundle.graph_id);
}

function bundleMarkdown(bundle: EakbKnowledgeBundle): string {
  return typeof bundle.markdown === 'string' ? bundle.markdown.trim() : '';
}

function bundleSummary(bundle: EakbKnowledgeBundle): string {
  return typeof bundle.summary === 'string' ? bundle.summary.trim() : '';
}

function bundleItems(bundle: EakbKnowledgeBundle): unknown[] {
  return Array.isArray(bundle.items) ? bundle.items : [];
}

function itemBody(item: unknown): string {
  if (!isPlainObject(item)) return '';
  return (
    readString(item.content) ||
    readString(item.text) ||
    readString(item.markdown) ||
    readString(item.summary) ||
    readString(item.title)
  );
}

function collectBundleEvidence(bundle: EakbKnowledgeBundle): EakbKnowledgeBundleEvidenceRef[] {
  const refs: EakbKnowledgeBundleEvidenceRef[] = [];
  const top = bundle.evidenceRefs ?? bundle.evidence_refs;
  if (Array.isArray(top)) refs.push(...top);
  for (const item of bundleItems(bundle)) {
    if (!isPlainObject(item)) continue;
    const nested = item.evidenceRefs ?? item.evidence_refs;
    if (Array.isArray(nested)) refs.push(...(nested as EakbKnowledgeBundleEvidenceRef[]));
  }
  return refs;
}

function mapDocRef(raw: EakbKnowledgeBundleEvidenceRef): EakbProposalEvidenceRef['doc_ref'] | undefined {
  const doc = raw.doc_ref ?? raw.docRef;
  if (!isPlainObject(doc)) return undefined;
  const corpus_id = readString(doc.corpus_id);
  const doc_id = readString(doc.doc_id);
  const version_id = readString(doc.version_id);
  if (!corpus_id || !doc_id || !version_id) return undefined;
  return { corpus_id, doc_id, version_id };
}

function mapEvidenceRef(raw: EakbKnowledgeBundleEvidenceRef): EakbProposalEvidenceRef | null {
  if (!isPlainObject(raw)) return null;
  const kind = readString(raw.kind);
  const ref = readString(raw.ref);
  if (!kind || !ref) return null;
  const mapped: EakbProposalEvidenceRef = { kind, ref };
  const digest = readString(raw.digest);
  if (digest) mapped.digest = digest;
  const excerpt = readString(raw.excerpt) || readString(raw.label);
  if (excerpt) mapped.excerpt = excerpt;
  const docRef = mapDocRef(raw);
  if (docRef) mapped.doc_ref = docRef;
  return mapped;
}

export function dedupeEvidenceRefs(
  refs: readonly EakbKnowledgeBundleEvidenceRef[]
): EakbProposalEvidenceRef[] {
  const seen = new Set<string>();
  const out: EakbProposalEvidenceRef[] = [];
  for (const raw of refs) {
    const mapped = mapEvidenceRef(raw);
    if (!mapped) continue;
    const key = `${mapped.kind}\0${mapped.ref}\0${mapped.digest ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mapped);
    if (out.length >= MAX_EVIDENCE_REFS) break;
  }
  return out;
}

function clipUtf8Bytes(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/u, '');
}

function proposalContent(bundle: EakbKnowledgeBundle): string {
  const markdown = bundleMarkdown(bundle);
  if (markdown) return clipUtf8Bytes(markdown, MAX_CONTENT_CHARS);
  const summary = bundleSummary(bundle);
  if (summary) return clipUtf8Bytes(summary, MAX_CONTENT_CHARS);
  const joined = bundleItems(bundle).map(itemBody).filter(Boolean).join('\n\n');
  return clipUtf8Bytes(joined, MAX_CONTENT_CHARS);
}

function firstMarkdownLine(markdown: string): string {
  return markdown
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find(Boolean) ?? '';
}

function proposalTitle(bundle: EakbKnowledgeBundle, explicit?: string): string {
  const given = readString(explicit);
  if (given) return given.slice(0, MAX_TITLE_CHARS);
  const heading = firstMarkdownLine(bundleMarkdown(bundle));
  if (heading) return heading.slice(0, MAX_TITLE_CHARS);
  const graphId = bundleGraphId(bundle);
  const fallback = graphId ? `Knowledge bundle ${graphId}` : 'Knowledge bundle';
  return fallback.slice(0, MAX_TITLE_CHARS);
}

function resolveAuthorityTier(
  requested: string | undefined,
  fallback: EakbWritableAuthorityTier
): EakbWritableAuthorityTier {
  if (requested && WRITABLE_TIERS.has(requested as EakbWritableAuthorityTier)) {
    return requested as EakbWritableAuthorityTier;
  }
  if (WRITABLE_TIERS.has(fallback)) return fallback;
  return DEFAULT_AUTHORITY_TIER;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const nested = value[key];
    if (nested === undefined) continue;
    out[key] = stableValue(nested);
  }
  return out;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableValue(value)) ?? 'null';
}

export function computeProposalIdempotencyKey(
  request: Omit<CreateProposalRequest, 'idempotency_key'> | CreateProposalRequest
): string {
  const { idempotency_key: _ignored, ...rest } = request as CreateProposalRequest;
  return createHash('sha256').update(stableJson(rest)).digest('hex');
}

export function isActiveKnowledgeBundle(bundle: EakbKnowledgeBundle | null | undefined): boolean {
  if (!bundle || !isPlainObject(bundle)) return false;
  if (!bundleGraphId(bundle)) return false;
  if (bundleMarkdown(bundle) || bundleSummary(bundle)) return true;
  return bundleItems(bundle).some((item) => Boolean(itemBody(item)));
}

function clipIdempotencyKey(value: string | undefined): string {
  return readString(value).slice(0, MAX_IDEMPOTENCY_KEY_CHARS);
}

export function buildProposalFromKnowledgeBundle(
  bundle: EakbKnowledgeBundle,
  opts: BuildProposalFromKnowledgeBundleOptions
): CreateProposalRequest {
  const authority_tier = resolveAuthorityTier(opts.authorityTier, DEFAULT_AUTHORITY_TIER);
  const request: CreateProposalRequest = {
    corpus_id: readString(opts.corpusId),
    title: proposalTitle(bundle, opts.title),
    authority_tier,
    content: proposalContent(bundle),
    evidence_refs: dedupeEvidenceRefs(collectBundleEvidence(bundle)),
    source_graph_id: bundleGraphId(bundle)
  };
  if (opts.targetDocId?.trim()) request.target_doc_id = opts.targetDocId.trim();
  if (opts.department?.trim()) request.department = opts.department.trim();
  if (opts.docType?.trim()) request.doc_type = opts.docType.trim();
  if (opts.tags?.length) request.tags = opts.tags.map((tag) => tag.trim()).filter(Boolean);
  if (opts.channelId?.trim()) request.source_channel_id = opts.channelId.trim();
  request.metadata = {
    source: 'context_graph_knowledge_bundle',
    item_count: bundleItems(bundle).length
  };
  request.idempotency_key =
    clipIdempotencyKey(opts.idempotencyKey) || computeProposalIdempotencyKey(request);
  return request;
}

function clientOptions(input: DistillGraphToEakbProposalInput): EakbClientOptions {
  return {
    env: input.env,
    store: input.store,
    timeoutMs: input.timeoutMs,
    signal: input.signal
  };
}

async function emitReceipt(
  onReceipt: DistillGraphToEakbProposalInput['onReceipt'],
  proposal: EakbKnowledgeProposal
): Promise<void> {
  if (!onReceipt) return;
  try {
    await onReceipt(proposal);
  } catch {
    // Receipt hook failures must not undo a successful Knowledge PR submit.
  }
}

async function distillGraphToEakbProposalInner(
  input: DistillGraphToEakbProposalInput
): Promise<DistillGraphToEakbOutcome> {
  const settings = readEakbSettings(input.store);
  if (settings.enabled === false) return { applied: false, fallbackReason: 'disabled' };
  if (!isActiveKnowledgeBundle(input.bundle)) {
    return { applied: false, fallbackReason: 'empty_bundle' };
  }

  const corpusId = readString(input.corpusId) || readString(settings.defaultCorpusId);
  if (!corpusId) return { applied: false, fallbackReason: 'missing_corpus_id' };

  const request = buildProposalFromKnowledgeBundle(input.bundle, {
    corpusId,
    title: input.title,
    targetDocId: input.targetDocId,
    department: input.department,
    tags: input.tags,
    channelId: input.channelId,
    authorityTier: input.authorityTier ?? settings.defaultAuthorityTier,
    idempotencyKey: input.idempotencyKey,
    docType: input.docType
  });

  const created = await createEakbProposal(request, clientOptions(input));
  if (!created.ok) {
    return {
      applied: false,
      fallbackReason: created.reason || 'unconfigured',
      statusCode: created.statusCode,
      conflict: created.conflict,
      request
    };
  }

  await emitReceipt(input.onReceipt, created.data.proposal);
  return {
    applied: true,
    proposal: created.data.proposal,
    deduped: created.data.deduped,
    request
  };
}

export async function distillGraphToEakbProposal(
  input: DistillGraphToEakbProposalInput
): Promise<DistillGraphToEakbOutcome> {
  try {
    return await distillGraphToEakbProposalInner(input);
  } catch {
    return { applied: false, fallbackReason: 'unexpected_error' };
  }
}
