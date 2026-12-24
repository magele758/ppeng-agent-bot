/**
 * Auto-distills a resolved BBS topic into an EAKB Knowledge PR and writes a
 * `kb_pr_submitted` receipt back to the channel. Fail-open: callers never see
 * throws, so topic resolution is never affected.
 */

import type { DatabaseSync } from 'node:sqlite';
import { distillGraphToEakbProposal } from '../eakb/distill-bridge.js';
import { readEakbSettings } from '../eakb/settings.js';
import type {
  DistillGraphToEakbApplied,
  EakbKnowledgeBundle,
  EakbKnowledgeBundleEvidenceRef,
  EakbKnowledgeProposal
} from '../eakb/types.js';
import { nowIso } from '../id.js';
import { channelContextGraphId, exportContextGraphKnowledgeBundle } from '../session/context-graph-client.js';
import { readContextGraphSettings } from '../session/context-graph-settings.js';
import { getImEventBus } from './event-bus.js';
import { ImChannelService } from './service.js';
import type { ImChannelRecord, ImEventKind, ImEventRecord, ImTopicStatus } from './types.js';

const FACT_KINDS = new Set<ImEventKind>(['text', 'fact_proposal', 'artifact_ref', 'task_receipt']);
const EVENT_PAGE_SIZE = 500;
const MAX_FACT_EVENTS = 200;
const MAX_EXCERPT_CHARS = 200;
/** Stays under the bridge's 512 KiB clip so the newest facts are not the ones cut off. */
const MAX_FACT_BYTES = 384 * 1024;

export interface ImAutoDistillStore {
  db: DatabaseSync;
  getDaemonControl<T = unknown>(key: string): T | undefined;
}

export interface ImAutoDistillInput {
  store: ImAutoDistillStore;
  /** Who resolved the topic; the receipt is posted under this identity. */
  principalId: string;
  channelId: string;
  /** Status before the update; pass it so edits to resolved topics do not redistill. */
  previousStatus?: ImTopicStatus;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  signal?: AbortSignal;
}

export type ImAutoDistillSource = 'context_graph' | 'channel_facts';

export interface ImAutoDistillOutcome {
  applied: boolean;
  proposal?: EakbKnowledgeProposal;
  deduped?: boolean;
  fallbackReason?: string;
  statusCode?: number;
  source?: ImAutoDistillSource;
  /** Absent when this proposal already has a receipt or posting it failed. */
  receiptEvent?: ImEventRecord;
}

interface SharedFact {
  mem_key: string;
  value: string;
  verification_state: string;
}

function skipped(fallbackReason: string): ImAutoDistillOutcome {
  return { applied: false, fallbackReason };
}

function settingsSkipReason(input: ImAutoDistillInput): string | undefined {
  const settings = readEakbSettings(input.store);
  if (!settings.enabled) return 'disabled';
  if (!settings.autoDistillOnResolve) return 'auto_distill_disabled';
  return input.previousStatus === 'resolved' ? 'already_resolved' : undefined;
}

function channelSkipReason(channel: ImChannelRecord): string | undefined {
  if (channel.kind !== 'bbs_topic') return 'not_bbs_topic';
  return channel.topicStatus === 'resolved' ? undefined : 'not_resolved';
}

async function graphBundle(input: ImAutoDistillInput, channel: ImChannelRecord): Promise<EakbKnowledgeBundle | null> {
  const settings = readContextGraphSettings(input.store);
  if (!settings.enabled) return null;
  const exported = await exportContextGraphKnowledgeBundle({
    graphId: channelContextGraphId(channel.id),
    viewerScopes: [`channel:${channel.id}`],
    env: input.env,
    signal: input.signal,
    timeoutMs: settings.timeoutMs
  });
  if (!exported?.applied || exported.items.length === 0) return null;
  return exported as unknown as EakbKnowledgeBundle;
}

function listPublicEvents(service: ImChannelService, principalId: string, channelId: string): ImEventRecord[] {
  const events: ImEventRecord[] = [];
  let afterSeq = 0;
  let hasMore = true;
  while (hasMore) {
    const page = service.listEventsPage(principalId, channelId, { afterSeq, limit: EVENT_PAGE_SIZE });
    events.push(...page.events.filter((event) => event.visibility === 'public'));
    afterSeq = page.nextSeq;
    hasMore = page.hasMore;
  }
  return events;
}

function isFact(event: ImEventRecord): boolean {
  return FACT_KINDS.has(event.kind)
    && event.provenance.authority !== 'external_untrusted'
    && event.body.trim() !== '';
}

/** Newest events that fit the byte budget, returned oldest first. */
function withinBudget(events: ImEventRecord[]): ImEventRecord[] {
  let bytes = 0;
  let start = events.length;
  while (start > 0) {
    bytes += Buffer.byteLength(events[start - 1]!.body);
    if (bytes > MAX_FACT_BYTES) break;
    start -= 1;
  }
  return events.slice(start);
}

/** Accepted answer first, then the most recent trusted public events. */
function selectFacts(events: ImEventRecord[], acceptedEventId?: string) {
  const accepted = events.find((event) => event.id === acceptedEventId && event.body.trim() !== '');
  const others = events.filter((event) => event !== accepted && isFact(event)).slice(-MAX_FACT_EVENTS);
  return { accepted, others: withinBudget(others) };
}

/** Channel-wide memory, minus anything authored by observers or external participants. */
function sharedFacts(db: DatabaseSync, channelId: string): SharedFact[] {
  return db.prepare(
    `SELECT m.mem_key,m.value,m.verification_state FROM im_shared_memories m
     WHERE m.principal_id='*' AND m.scope_kind IN ('channel','thread') AND m.scope_id=?
       AND NOT EXISTS (SELECT 1 FROM im_participants p WHERE p.channel_id=m.scope_id AND p.participant_id=m.author_id
         AND (p.role='observer' OR p.participant_kind='external'))
     ORDER BY m.mem_key,m.scope_kind`
  ).all(channelId) as unknown as SharedFact[];
}

/** Keeps peer-controlled names from opening new markdown blocks. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Quoted so peer text cannot forge the document's headings or attributions. */
function eventSection(event: ImEventRecord): string {
  const quoted = event.body.trim().replace(/^/gm, '> ');
  return `### #${event.seq} ${oneLine(event.senderId)} (${event.provenance.authority})\n\n${quoted}`;
}

function memoryLine(memory: SharedFact): string {
  return oneLine(`- ${memory.mem_key}: ${memory.value} (${memory.verification_state})`);
}

function eventEvidence(event: ImEventRecord): EakbKnowledgeBundleEvidenceRef[] {
  return [
    { kind: 'im_event', ref: event.id, excerpt: event.body.slice(0, MAX_EXCERPT_CHARS) },
    ...event.evidenceRefs.map((ref) => ({ ...ref }))
  ];
}

function markdownSection(heading: string, blocks: string[]): string[] {
  return blocks.length ? [`## ${heading}`, ...blocks] : [];
}

function channelFactsBundle(
  service: ImChannelService,
  principalId: string,
  channel: ImChannelRecord
): EakbKnowledgeBundle | null {
  const { accepted, others } = selectFacts(listPublicEvents(service, principalId, channel.id), channel.acceptedEventId);
  const memories = sharedFacts(service.db, channel.id);
  if (!accepted && others.length === 0 && memories.length === 0) return null;
  const markdown = [
    `# ${oneLine(channel.title)}`,
    ...markdownSection('Accepted answer', accepted ? [eventSection(accepted)] : []),
    ...markdownSection('Channel facts', others.map(eventSection)),
    ...markdownSection('Shared memory', memories.map(memoryLine))
  ].join('\n\n');
  return {
    graphId: channelContextGraphId(channel.id),
    markdown,
    // The bridge caps evidence refs from the front: accepted answer, then newest first.
    items: [...(accepted ? [accepted] : []), ...[...others].reverse()].map((event) => ({ id: event.id, content: event.body, evidenceRefs: eventEvidence(event) }))
  };
}

/**
 * Matches on the server-set taint flag rather than an idempotency key, which any
 * writer could claim first and thereby suppress the real receipt.
 */
function hasReceipt(db: DatabaseSync, channelId: string, proposalId: string): boolean {
  return db.prepare(
    `SELECT 1 FROM im_events e, json_each(e.provenance,'$.taintFlags') flag
     WHERE e.channel_id=? AND e.kind='kb_pr_submitted' AND flag.value='auto_distill'
       AND json_extract(e.structured_data,'$.proposalId')=?`
  ).get(channelId, proposalId) !== undefined;
}

function postReceipt(
  service: ImChannelService,
  input: ImAutoDistillInput,
  channelId: string,
  outcome: DistillGraphToEakbApplied,
  source: ImAutoDistillSource
): ImEventRecord | undefined {
  const { proposal, deduped, request } = outcome;
  if (hasReceipt(service.db, channelId, proposal.proposal_id)) return undefined;
  const receipt = {
    proposalId: proposal.proposal_id,
    corpusId: proposal.corpus_id || request.corpus_id,
    title: proposal.title,
    status: String(proposal.status || 'pending'),
    deduped
  };
  const { event } = service.postEvent(input.principalId, channelId, {
    kind: 'kb_pr_submitted',
    body: `Knowledge PR submitted: ${receipt.title} (${receipt.proposalId})`,
    structuredData: { ...receipt, source },
    // The title can echo peer content, so never mount it as a direct human instruction.
    provenance: { mustFenceAsData: true, taintFlags: ['auto_distill'] }
  });
  const bus = getImEventBus(input.store);
  bus.emit({ type: 'im_event', channelId, event });
  bus.emit({ type: 'im_kb_pr_submitted', channelId, receipt: { channelId, ...receipt, ts: nowIso() } });
  return event;
}

function tryPostReceipt(...args: Parameters<typeof postReceipt>): ImEventRecord | undefined {
  try {
    return postReceipt(...args);
  } catch {
    // The Knowledge PR already exists upstream; a receipt failure must not hide it.
    return undefined;
  }
}

function recheckBeforeSubmit(
  input: ImAutoDistillInput,
  service: ImChannelService
): string | undefined {
  const settings = readEakbSettings(input.store);
  if (!settings.enabled) return 'disabled';
  if (!settings.autoDistillOnResolve) return 'auto_distill_disabled';
  const latest = service.getChannel(input.principalId, input.channelId);
  return channelSkipReason(latest);
}

async function submitTopic(input: ImAutoDistillInput): Promise<ImAutoDistillOutcome> {
  const service = new ImChannelService(input.store);
  const channel = service.getChannel(input.principalId, input.channelId);
  const reason = channelSkipReason(channel);
  if (reason) return skipped(reason);

  const graph = await graphBundle(input, channel);
  const postExportSkip = recheckBeforeSubmit(input, service);
  if (postExportSkip) return skipped(postExportSkip);

  const source: ImAutoDistillSource = graph ? 'context_graph' : 'channel_facts';
  const bundle = graph ?? channelFactsBundle(service, input.principalId, channel);
  if (!bundle) return skipped('empty_bundle');

  const outcome = await distillGraphToEakbProposal({
    bundle,
    title: channel.title,
    channelId: channel.id,
    store: input.store,
    env: input.env,
    signal: input.signal
  });
  if (!outcome.applied) {
    return { applied: false, fallbackReason: outcome.fallbackReason, statusCode: outcome.statusCode, source };
  }
  const receiptEvent = tryPostReceipt(service, input, channel.id, outcome, source);
  return { applied: true, proposal: outcome.proposal, deduped: outcome.deduped, source, receiptEvent };
}

/** Call after a topic status update; safe to fire and forget. */
export async function autoDistillResolvedTopic(input: ImAutoDistillInput): Promise<ImAutoDistillOutcome> {
  try {
    const reason = settingsSkipReason(input);
    return reason ? skipped(reason) : await submitTopic(input);
  } catch {
    return skipped('unexpected_error');
  }
}
