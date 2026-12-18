import { BOT_COMPRESSION_TIMEOUT_MS, CompactSummaryTimeout, summaryCoolingDown, summarizeWithinDeadline } from '../session/compact-summary-deadline.js';
import {
  adapterForWindowBudget,
  extractUpstreamContextLimit,
  recordObservedUpstreamContextLimit,
  resolveBotWindowBudget
} from '../session/history/window.js';

/** Long chats get an LLM summary even while still under the token threshold. */
export const LONG_SESSION_COMPACT_MESSAGES = 56;

function compactForce(opts: { force?: boolean } | undefined, messageCount: number): boolean {
  return opts?.force === true || messageCount >= LONG_SESSION_COMPACT_MESSAGES;
}
/**
 * Auto-compact + transcript archive, extracted from RawAgentRuntime.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { lifecycleBlocks, runLifecycleHook } from '../hooks/lifecycle-hooks.js';
import { createLogger } from '../logger.js';
import { principalFromSession } from '../bots/bot-identity.js';
import { resolveBotMemoryAgentId } from '../memory/bot-memory-scope.js';
import { memoryBackendFromEnv } from '../memory/memory-backend.js';
import {
  clearCompactSummaryStale,
  compactDeletionPrompt,
  deletedFactKeysFrom,
  redactPartsForDeletedFacts,
  scrubProjectionText
} from '../memory/memory-projection.js';
import { isMemoryContextAppendixText } from '../memory/memory-gate.js';
import type { ExtensionRegistry } from '../extensions/extension-registry.js';
import type { ModelAdapter, RunContext, SessionMessage, SessionRecord } from '../types.js';
import {
  COMPACT_KEEP_RECENT,
  isContextOverflowError,
  runAutoCompact,
  selectCompactableClosedRange
} from '../session/auto-compact.js';
import {
  BOT_HYGIENE_KEEP_RECENT,
  botCompactInstruction,
  botSummaryHistory,
  botCompactTokenThresholds,
  isCanonicalBotChat,
  overflowKeepRecentLadder,
  pruneLargeToolOutputs,
  selectBotCompactTier,
  type BotCompactTier
} from '../session/bot-compact-policy.js';
import { resolveHistoryTokenBudget, resolveMaxContextTokens } from '../session/session-budget.js';
import { isToolWaveOpen } from '../session/surface-invariants.js';
import { estimateMessageTokens } from '../model/token-estimate.js';
import { invalidateStaleWarmContactSheet } from '../image-assets.js';
import {
  appendWorkingLogEntry,
  workingLogEnabled,
  workingLogPath
} from '../session/working-log.js';
import type { SqliteStateStore } from '../storage.js';
import type { TraceEvent } from '../stores/trace.js';
import {
  capRollingSummaryText,
  compactSummaryMaxChars
} from '../turn/prepare-view.js';
import { textPart } from './session-facade.js';
import {
  boundedSourceSummary,
  contextSourceNavigation,
  continuationSummaryInstruction,
  HISTORICAL_SUMMARY_NOTICE
} from '../session/context-sources.js';
import {
  ingestBotPrunedToolResults,
  markSessionContextGraphSynced
} from '../session/bot-context-graph.js';
import { readContextGraphSettings } from '../session/context-graph-settings.js';
import {
  applyPrunedEventsToMessages,
  attachContextGraphArtifactBlock,
  computeContextGraphBodyBudget,
  ingestAndCompileSessionArtifacts,
  stripContextGraphArtifactBlock,
  type ContextGraphBodyBudget,
  type ContextGraphCompactionOutcome
} from '../session/context-graph-client.js';

const log = createLogger('compact-host');

function emitContextGraphTrace(
  host: CompactHost,
  sessionId: string,
  cg: ContextGraphCompactionOutcome | null
): void {
  if (cg === null) return;
  void host.emitTrace(sessionId, {
    kind: 'cg_compaction',
    payload: {
      applied: cg.applied,
      durationMs: cg.durationMs,
      prunedCount: cg.prunedCount,
      charsSaved: cg.charsSaved,
      blockChars: cg.artifactBlock?.length ?? 0,
      fallbackReason: cg.fallbackReason
    }
  });
}

async function runContextGraphCompaction(
  host: CompactHost,
  sessionId: string,
  messages: readonly SessionMessage[],
  budget: ContextGraphBodyBudget,
  signal?: AbortSignal
): Promise<ContextGraphCompactionOutcome | null> {
  const cgSettings = readContextGraphSettings(host.store);
  if (!cgSettings.enabled) return null;
  const cg = await ingestAndCompileSessionArtifacts({
    sessionId,
    messages,
    signal,
    maxOutputChars: budget.maxOutputChars
  });
  if (cg?.applied) markSessionContextGraphSynced(host.store, sessionId, cg.graphId);
  emitContextGraphTrace(host, sessionId, cg);
  return cg;
}

function finalizeSummaryWithContextGraph(
  summary: string,
  cg: ContextGraphCompactionOutcome | null,
  budget: ContextGraphBodyBudget
): string {
  if (!cg?.applied) return summary;
  const block = budget.maxOutputChars !== undefined ? cg.artifactBlock : '';
  return attachContextGraphArtifactBlock(summary, block, budget.bodyRoom);
}

/** Short note of the span about to be summarized. Empty when there is no user/assistant text. */
function conclusionBody(message: SessionMessage): string {
  const text = message.parts
    .filter((part): part is Extract<SessionMessage['parts'][number], { type: 'text' }> => part.type === 'text')
    .map((part) => part.text.trim())
    .filter((part) => part && !isMemoryContextAppendixText(part))
    .join(' ')
    .replace(/\s+/g, ' ');
  if (text) return text.slice(0, 160);
  const images = message.parts.flatMap((part) => (part.type === 'image' ? [`[image ${part.assetId}]`] : []));
  if (images.length === 0) return '';
  return images.join(' ').slice(0, 160);
}

export function shortCompactConclusion(messages: SessionMessage[], maxChars = 480): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = conclusionBody(message);
    if (!text) continue;
    lines.push(`${message.role}: ${text}`);
  }
  if (lines.length === 0) return '';
  const picked = lines.length <= 4 ? lines : [lines[0]!, lines[1]!, '…', lines[lines.length - 1]!];
  const body = ['压缩前结论', ...picked].join('\n');
  return body.length > maxChars ? `${body.slice(0, maxChars)}…` : body;
}

function compactNoteKey(messages: SessionMessage[]): string {
  const seqs = messages.map((message) => message.seq).filter((seq): seq is number => typeof seq === 'number');
  if (seqs.length === 0) return `compact:${Date.now().toString(36)}`;
  return `compact:${seqs[0]}-${seqs[seqs.length - 1]}`;
}

const COMPACT_NOTE_MAX_CHARS = 480;
const COMPACT_NOTE_LINE_CHARS = 160;
const COMPACT_NOTE_MAX_LINES = 4;
/** Structured summaries carry six sections, so their note gets a larger budget. */
const COMPACT_NOTE_STRUCTURED_MAX_CHARS = 800;
const COMPACT_NOTE_HEADER = '压缩摘要结论';
const SUMMARY_SECTIONS = ['Goal', 'Constraints', 'Progress', 'Decisions', 'Files', 'Next steps'] as const;
const SUMMARY_SECTION_HEAD = /^[\s#>*\-•]*(goal|constraints|progress|decisions|files|next steps)\**\s*(?:[:：]\**\s*(.*)|)$/i;

function cleanSummaryLine(line: string): string {
  return line.replace(/^[\s#>*\-•]+/, '').replace(/\s+/g, ' ').trim();
}

/** Section name -> its text, for summaries that follow the structured Goal/…/Next steps layout. */
function parseSummarySections(summary: string): Map<(typeof SUMMARY_SECTIONS)[number], string> | undefined {
  const bodies = new Map<(typeof SUMMARY_SECTIONS)[number], string[]>();
  let current: string[] | undefined;
  for (const raw of summary.split('\n')) {
    const head = SUMMARY_SECTION_HEAD.exec(raw.trim());
    if (head) {
      const name = SUMMARY_SECTIONS.find((section) => section.toLowerCase() === head[1]!.toLowerCase())!;
      current = bodies.get(name) ?? [];
      bodies.set(name, current);
      const inline = cleanSummaryLine(head[2] ?? '');
      if (inline) current.push(inline);
      continue;
    }
    const line = cleanSummaryLine(raw);
    if (current && line) current.push(line);
  }
  const filled = new Map<(typeof SUMMARY_SECTIONS)[number], string>();
  for (const name of SUMMARY_SECTIONS) {
    const text = bodies.get(name)?.join('; ');
    if (text) filled.set(name, text);
  }
  return filled.size >= 2 ? filled : undefined;
}

function clipWithEllipsis(text: string, limit: number): string {
  const max = Math.max(0, Math.floor(limit));
  if (text.length <= max) return text;
  if (max === 0) return '';
  if (max === 1) return '…';
  return `${text.slice(0, max - 1)}…`;
}

function structuredSummaryConclusion(
  sections: Map<(typeof SUMMARY_SECTIONS)[number], string>,
  maxChars: number
): string {
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) return '';
  const present = SUMMARY_SECTIONS.filter((name) => sections.has(name));
  // Short sections free room for later ones; Decisions and Next steps are never starved.
  const order = [...present].sort((a, b) => sections.get(a)!.length - sections.get(b)!.length);
  let remaining = Math.max(0, limit - COMPACT_NOTE_HEADER.length - 1);
  const lines = new Map<string, string>();
  order.forEach((name, index) => {
    const share = Math.floor(remaining / (order.length - index));
    const room = Math.max(1, share - name.length - 3);
    const text = sections.get(name)!;
    const line = `${name}: ${clipWithEllipsis(text, room)}`;
    lines.set(name, line);
    remaining = Math.max(0, remaining - (line.length + 1));
  });
  const body = [COMPACT_NOTE_HEADER, ...present.map((name) => lines.get(name)!)].join('\n');
  return clipWithEllipsis(body, limit);
}

/**
 * Short conclusion cut from the LLM summary this compaction already produced.
 * A structured summary keeps its Goal / Constraints / Decisions / Next steps;
 * plain text keeps its first lines. Empty when the summary has no usable text.
 */
export function shortCompactSummaryConclusion(summary: string, maxChars?: number): string {
  const sections = parseSummarySections(summary);
  if (sections) return structuredSummaryConclusion(sections, maxChars ?? COMPACT_NOTE_STRUCTURED_MAX_CHARS);
  const limit = maxChars ?? COMPACT_NOTE_MAX_CHARS;
  const lines = summary
    .split('\n')
    .map((line) => cleanSummaryLine(line))
    .filter(Boolean)
    .slice(0, COMPACT_NOTE_MAX_LINES)
    .map((line) => clipWithEllipsis(line, COMPACT_NOTE_LINE_CHARS));
  if (lines.length === 0) return '';
  const body = [COMPACT_NOTE_HEADER, ...lines].join('\n');
  return clipWithEllipsis(body, limit);
}

/**
 * Keep a short conclusion on the bot's session.long before the lossy replace.
 * Uses the summary when there is one, else the heuristic cut of the span.
 * Ordinary chats return immediately. Failures are warned and never thrown.
 */
function persistBotCompactLong(
  host: CompactHost,
  context: RunContext,
  older: SessionMessage[],
  summary?: string
): void {
  try {
    const agentId = resolveBotMemoryAgentId(context.session, host.store);
    if (!agentId) return;
    const note =
      (summary ? shortCompactSummaryConclusion(summary) : '') || shortCompactConclusion(older);
    if (!note) return;
    if (memoryBackendFromEnv() !== 'agent') {
      // session / dual: session_memory is what memory_get(long) and the appendix read.
      host.store.upsertSessionMemory({
        sessionId: context.session.id,
        scope: 'long',
        key: compactNoteKey(older),
        value: note,
        importance: 0.55,
        source: 'inferred',
        metadata: { source: 'compact' },
        agentId
      });
      return;
    }
    // A local install has no saved userId; its installation principal owns the note.
    const principal = principalFromSession(host.store, context.session);
    const userId =
      typeof context.session.metadata?.userId === 'string' ? context.session.metadata.userId : principal.userId;
    const tenantId =
      typeof context.session.metadata?.tenantId === 'string' ? context.session.metadata.tenantId : principal.tenantId;
    host.store.agentMemory().set({
      scope: 'session.long',
      namespace: 'default',
      key: compactNoteKey(older),
      value: note,
      sessionId: context.session.id,
      userId,
      tenantId,
      agentId,
      importance: 0.55,
      source: 'compact',
      sourceRefs: older.map(message => ({sessionId: context.session.id, messageId: message.id, seq: message.seq})),
      confidence: 'medium'
    });
  } catch (e) {
    log.warn(`bot compact memory write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Last prompt shape per session; `toolSchemaTokens` is the exact tool-schema size when known. */
export interface CompactTurnShape {
  systemPromptChars: number;
  toolCount: number;
  toolSchemaTokens?: number;
}

export interface CompactOptions {
  force?: boolean;
  summaryTimeoutMs?: number;
  thresholdOnly?: boolean;
  summarySignal?: AbortSignal;
  summaryIsCurrent?: () => boolean;
  /** Bot only: extend an active summary lease before a new summarization call or Pass 2 continuation. */
  renewSummaryLease?: () => boolean;
  /** Bot only: compacted history must estimate at or below this many tokens when possible. */
  fitHistoryTokens?: number;
  /** Bot only: tail kept verbatim. Overflow compaction may tighten it along the ladder. */
  keepRecent?: number;
  /** Bot only: skip LLM summarization and only prune oversized trailing tool results. */
  pruneOnly?: boolean;
  /** Bot only: undocumented upstream overflow — also compact earlier closed post-user tool waves. */
  compactPostUserWaves?: boolean;
  /** Bot only: called synchronously right after WAL replacement commits, before async archive writes. */
  onAfterWalCommit?: () => void;
}

export interface CompactHost {
  store: SqliteStateStore;
  stateDir: string;
  modelAdapter: ModelAdapter;
  resolveModelAdapter?(session: SessionRecord): ModelAdapter;
  /** Actual adapter selected for this attempt (including a fallback). */
  resolveContextAdapter?(session: SessionRecord): ModelAdapter;
  extensionRegistry: ExtensionRegistry;
  turnShapeBySession: Map<string, CompactTurnShape>;
  emitTrace(sessionId: string, event: Omit<TraceEvent, 'ts' | 'sessionId'>): void;
  prepareMessagesForModel(session: SessionRecord, messages: SessionMessage[]): Promise<SessionMessage[]>;
}

/**
 * read_file resolves a relative path against the workspace. stateDir defaults
 * to `<workspace>/.agent-state`, so the parent of stateDir is that root.
 * Falls back to an absolute path only when the file is outside that parent.
 */
function archivePathForModel(stateDir: string, filePath: string): string {
  const rel = relative(resolve(stateDir, '..'), resolve(filePath));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) {
    return resolve(filePath);
  }
  return rel.split(sep).join('/');
}

export async function archiveMessages(
  stateDir: string,
  sessionId: string,
  messages: SessionMessage[]
): Promise<string> {
  const dir = join(stateDir, 'transcripts', sessionId);
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, `${Date.now()}.jsonl`);
  await writeFile(path, messages.map((message) => JSON.stringify(message)).join('\n'), 'utf8');
  return archivePathForModel(stateDir, path);
}

function isSummaryCancelled(opts?: Pick<CompactOptions, 'summarySignal' | 'summaryIsCurrent'>): boolean {
  return Boolean(opts?.summarySignal?.aborted || opts?.summaryIsCurrent?.() === false);
}

function raceWithSummaryAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<
  | { value: T; timedOut: false; aborted: false }
  | { value: undefined; timedOut: boolean; aborted: boolean }
> {
  if (!signal && !(typeof timeoutMs === 'number' && timeoutMs > 0)) {
    return promise.then((value) => ({ value, timedOut: false as const, aborted: false as const }));
  }
  if (signal?.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ value: undefined, timedOut: false, aborted: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      promise.catch(() => {});
      resolve({ value: undefined, timedOut: false, aborted: true });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (typeof timeoutMs === 'number' && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        promise.catch(() => {});
        resolve({ value: undefined, timedOut: true, aborted: false });
      }, timeoutMs);
      timer.unref?.();
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) resolve({ value: undefined, timedOut: false, aborted: true });
        else resolve({ value, timedOut: false, aborted: false });
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) resolve({ value: undefined, timedOut: false, aborted: true });
        else reject(error);
      }
    );
  });
}

async function passCompactHooks(host: CompactHost, context: RunContext, opts?: CompactOptions): Promise<boolean> {
  if (isSummaryCancelled(opts)) return false;
  const preCompactRace = await raceWithSummaryAbort(
    runLifecycleHook(process.env, {
      phase: 'pre_compact',
      sessionId: context.session.id,
      context: { reason: opts?.force ? 'overflow' : 'token_threshold' }
    }),
    opts?.summarySignal,
    opts?.summaryTimeoutMs
  );
  if (preCompactRace.timedOut) {
    void host.emitTrace(context.session.id, {
      kind: 'compact_skipped',
      payload: { reason: 'hook_timeout', phase: 'pre_compact' }
    });
    return false;
  }
  const preCompact = preCompactRace.value;
  if (!preCompact || isSummaryCancelled(opts)) return false;
  if (lifecycleBlocks(preCompact)) {
    void host.emitTrace(context.session.id, {
      kind: 'compact_skipped',
      payload: { reason: preCompact.message ?? 'pre_compact blocked' }
    });
    return false;
  }
  if (preCompact.systemMessage || preCompact.message) {
    host.store.appendMessage(context.session.id, 'system', [
      textPart(`[pre-compact] ${preCompact.systemMessage ?? preCompact.message}`)
    ]);
  }
  if (isSummaryCancelled(opts)) return false;
  const onCompactRace = await raceWithSummaryAbort(
    host.extensionRegistry.run('on_compact', {
      sessionId: context.session.id,
      agentId: context.agent.id,
      meta: { reason: opts?.force ? 'overflow' : 'token_threshold' }
    }),
    opts?.summarySignal,
    opts?.summaryTimeoutMs
  );
  if (onCompactRace.timedOut) {
    void host.emitTrace(context.session.id, {
      kind: 'compact_skipped',
      payload: { reason: 'hook_timeout', phase: 'on_compact' }
    });
    return false;
  }
  const onCompactExt = onCompactRace.value;
  if (!onCompactExt || isSummaryCancelled(opts)) return false;
  if (onCompactExt.block) {
    void host.emitTrace(context.session.id, {
      kind: 'compact_skipped',
      payload: { reason: onCompactExt.message ?? 'on_compact extension blocked' }
    });
    return false;
  }
  if (onCompactExt.systemMessage) {
    host.store.appendMessage(context.session.id, 'system', [
      textPart(`[on-compact] ${onCompactExt.systemMessage}`)
    ]);
  }
  return true;
}

export async function autoCompactSession(
  host: CompactHost,
  context: RunContext,
  opts?: CompactOptions
): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
  if (!(await passCompactHooks(host, context, opts))) return {};
  const session = host.store.getSession(context.session.id) ?? context.session;
  const deletion = compactDeletionPrompt(session.metadata);
  const force = compactForce(opts, host.store.foldMessages(session.id).length) || deletion.force;
  if (isCanonicalBotChat(session)) {
    return maybeCompactCanonicalBot(host, context, opts?.thresholdOnly ? opts.force === true : force, opts);
  }

  const tokenThreshold = resolveHistoryTokenBudget(
    'RAW_AGENT_COMPACT_TOKEN_THRESHOLD',
    host.turnShapeBySession.get(context.session.id) ?? {}
  );
  const result: Awaited<ReturnType<typeof runAutoCompact>> = await runAutoCompact({
    store: host.store,
    session: sessionForDeletedFacts(host.store.getSession(context.session.id) ?? context.session),
    agent: context.agent,
    tokenThreshold,
    force,
    summarize: async (older) => {
      const maxChars = compactSummaryMaxChars(process.env, tokenThreshold);
      const cgBudget = computeContextGraphBodyBudget(maxChars, contextSourceNavigation(older));
      const cg = await runContextGraphCompaction(host, context.session.id, older, cgBudget, opts?.summarySignal);
      const messagesForSummary = redactSummaryMessages(
        cg?.applied ? applyPrunedEventsToMessages(older, cg.prunedEvents) : older,
        host.store.getSession(context.session.id)?.metadata ?? context.session.metadata
      );
      const adapter = host.resolveModelAdapter?.(context.session) ?? host.modelAdapter;
      let summary: string;
      try {
        const note = compactDeletionPrompt(host.store.getSession(context.session.id)?.metadata ?? context.session.metadata).note;
        summary = await adapter.summarizeMessages({
          agent: context.agent,
          messages: [...messagesForSummary, instructionMessage(context.session.id, [continuationSummaryInstruction(), note].filter(Boolean).join('\n'))],
          reason: `compact session ${context.session.id}`
        });
      } catch (e) {
        persistBotCompactLong(host, context, older);
        throw e;
      }
      // Runs before runAutoCompact appends the replacement, with no await in between.
      persistBotCompactLong(host, context, older, adapter.name === 'heuristic' ? undefined : summary);
      if (!summary.trim()) return summary;
      const summaryWithArtifacts = finalizeSummaryWithContextGraph(summary, cg, cgBudget);
      return boundedSourceSummary(summaryWithArtifacts, older, maxChars).text;
    },
    archive: (older) => archiveMessages(host.stateDir, context.session.id, older),
    prepareView: (msgs) => host.prepareMessagesForModel(context.session, msgs),
    capSummary: (text) => {
      const maxSummaryChars = compactSummaryMaxChars(process.env, tokenThreshold);
      return capRollingSummaryText(text, maxSummaryChars);
    }
  }).catch(() => ({ didCompact: false, pruned: false, skippedReason: 'summary_failed' }));

  return finishPlainAutoCompact(host, context, result, opts);
}

function finishPlainAutoCompact(
  host: CompactHost,
  context: RunContext,
  result: { didCompact?: boolean; pruned?: boolean; skippedReason?: string; replaced?: { startSeq: number; endSeq: number } },
  opts?: CompactOptions
): { replaced?: { startSeq: number; endSeq: number } } {
  if (result.skippedReason) {
    void host.emitTrace(context.session.id, {
      kind: 'compact_skipped',
      payload: { reason: result.skippedReason }
    });
    return {};
  }
  clearContactAfterPlainCompact(host, context.session.id, result, opts);
  if (result.didCompact || result.pruned) notePlainCompact(host, context.session.id, result);
  if (result.didCompact) clearCompactSummaryStale(host.store, context.session.id);
  return { replaced: result.replaced };
}

function notePlainCompact(
  host: CompactHost,
  sessionId: string,
  result: { didCompact?: boolean; pruned?: boolean; replaced?: { startSeq: number; endSeq: number } }
): void {
  if (result.didCompact && workingLogEnabled(process.env) && result.replaced) {
    appendWorkingLogEntry(workingLogPath(host.stateDir, sessionId), {
      kind: 'compact_anchor',
      content: `Compacted seq ${result.replaced.startSeq}-${result.replaced.endSeq} into a replace summary.`
    });
  }
  void host.emitTrace(sessionId, {
    kind: 'compact',
    payload: { replaced: result.replaced, pruned: result.pruned, didCompact: result.didCompact }
  });
}

async function maybeCompactCanonicalBot(
  host: CompactHost,
  context: RunContext,
  force: boolean,
  opts?: CompactOptions
): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
  if (!opts?.force && summaryCoolingDown(host.store, context.session.id)) {
    void host.emitTrace(context.session.id, { kind: 'compact_skipped', payload: { reason: 'summary_cooldown' } });
    return {};
  }
  return compactCanonicalBot(host, context, { ...opts, force });
}

/** Oldest original message already absorbed by an earlier summary round of this session. */
function earliestCompactedSeq(host: CompactHost, sessionId: string): number | undefined {
  const row = host.store.db
    .prepare("SELECT MIN(replaces_start) AS seq FROM session_messages WHERE session_id = ? AND surface_op = 'replace' AND key = 'compact-summary'")
    .get(sessionId) as { seq: number | null } | undefined;
  return typeof row?.seq === 'number' ? row.seq : undefined;
}

/** Upper bound on the summary that replaces the span, in chars. */
const OVERFLOW_SUMMARY_CHARS = 6_000;

function fitBoundedSummaryChars(baseLimit: number, fit: number | undefined): number {
  if (fit === undefined) return baseLimit;
  const budgetChars = Math.max(256, Math.min(OVERFLOW_SUMMARY_CHARS, Math.floor(fit * 2)));
  return Math.min(baseLimit, budgetChars);
}

function boundPartForSummary(part: SessionMessage['parts'][number], perPartChars: number): SessionMessage['parts'][number] {
  if ((part.type === 'text' || part.type === 'reasoning') && part.text.length > perPartChars) {
    return { ...part, text: `${part.text.slice(0, perPartChars)}…[truncated for summary]` };
  }
  if (part.type === 'tool_result' && part.content.length > perPartChars) {
    return { ...part, content: `${part.content.slice(0, perPartChars)}…[truncated for summary]` };
  }
  if (part.type === 'tool_call') {
    const serialized = JSON.stringify(part.input ?? {});
    if (serialized.length > perPartChars) {
      return {
        ...part,
        input: { _truncated: true, preview: serialized.slice(0, Math.max(32, perPartChars - 36)) }
      };
    }
  }
  return part;
}

/** Bound the summarization input copy so an oversized span (including tool_call inputs / reasoning / escaped chars) cannot overflow the summarizer itself. */
function boundSummaryInput(
  messages: readonly SessionMessage[],
  prior: string,
  maxInputTokens: number
): { prior: string; messages: SessionMessage[] } {
  const maxChars = Math.max(1_024, Math.floor(maxInputTokens * 3));
  let boundedPrior = prior.length > Math.floor(maxChars * 0.25)
    ? `${prior.slice(0, Math.floor(maxChars * 0.25))}…`
    : prior;
  const totalParts = Math.max(1, messages.reduce((sum, message) => sum + Math.max(1, message.parts.length), 0));
  const perPartChars = Math.max(96, Math.floor((maxChars - boundedPrior.length) / totalParts) - 48);
  const boundedMessages = messages.map((message) => {
    let changed = false;
    const parts = message.parts.map((part) => {
      const next = boundPartForSummary(part, perPartChars);
      if (next !== part) changed = true;
      return next;
    });
    return changed ? { ...message, parts } : message;
  });
  const payloadLen = (p: string, list: SessionMessage[]) =>
    JSON.stringify({ previousSummary: p, history: list }).length;
  while (boundedMessages.length > 1 && payloadLen(boundedPrior, boundedMessages) > maxChars) {
    boundedMessages.shift();
  }
  if (boundedMessages.length === 1 && payloadLen(boundedPrior, boundedMessages) > maxChars) {
    const only = boundedMessages[0]!;
    const rawPreview = JSON.stringify(only.parts);
    const prefix = `[truncated oversized ${only.role} message for summary] `;
    let hi = Math.min(rawPreview.length, maxChars);
    let lo = 0;
    let best = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate: SessionMessage[] = [{ ...only, parts: [textPart(`${prefix}${rawPreview.slice(0, mid)}`)] }];
      if (payloadLen(boundedPrior, candidate) <= maxChars) {
        best = rawPreview.slice(0, mid);
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    boundedMessages[0] = { ...only, parts: [textPart(`${prefix}${best}`)] };
  }
  // Final safety cap in case escaped prior text alone pushed the payload over maxChars.
  while (boundedPrior.length > 0 && payloadLen(boundedPrior, boundedMessages) > maxChars) {
    boundedPrior = boundedPrior.slice(0, Math.floor(boundedPrior.length / 2));
  }
  return { prior: boundedPrior, messages: boundedMessages };
}

/** Index where trailing metadata rows (`compact-summary` or synthetic `system` notices like `[on-compact]`) begin. */
function trailingMetaStartIndex(folded: readonly SessionMessage[]): number {
  let end = folded.length;
  while (
    end > 0 &&
    (folded[end - 1]?.key === 'compact-summary' || folded[end - 1]?.role === 'system') &&
    typeof folded[end - 1]?.seq === 'number'
  ) {
    end -= 1;
  }
  return end;
}

/**
 * Ensures a leading `compact-summary` never blocks older raw turns and trailing WAL
 * metadata rows (`compact-summary` or hook-injected `system` notices such as `[on-compact]`)
 * never steal the `keepRecent` tail (which at `keepRecent=1` would otherwise compact away
 * the latest closed tool wave / last real conversational message).
 */
function selectCompactableNonSummaryRange(
  folded: SessionMessage[],
  keepRecent: number
): ReturnType<typeof selectCompactableClosedRange> {
  const metaStart = trailingMetaStartIndex(folded);
  const trailingMetaCount = folded.length - metaStart;
  const withoutTrailingMetaAndSummaries = folded
    .slice(0, metaStart)
    .filter((m) => m.key !== 'compact-summary');
  if (trailingMetaCount > 0 && keepRecent <= trailingMetaCount) {
    return selectCompactableClosedRange(withoutTrailingMetaAndSummaries, keepRecent);
  }
  const direct = selectCompactableClosedRange(folded, keepRecent);
  const lastReal = withoutTrailingMetaAndSummaries[withoutTrailingMetaAndSummaries.length - 1];
  const swallowsLastReal = Boolean(lastReal && direct?.older.some((m) => m.id === lastReal.id));
  if (direct && !swallowsLastReal && !direct.older.every((m) => m.key === 'compact-summary')) {
    return direct;
  }
  if (withoutTrailingMetaAndSummaries.length === folded.length) return direct;
  return (
    selectCompactableClosedRange(withoutTrailingMetaAndSummaries, keepRecent) ??
    (swallowsLastReal ? null : direct)
  );
}

/**
 * Closed range to summarize. Without a fit target this is the single tier range.
 * With one, the kept tail tightens along the ladder until the compacted view is
 * estimated to fit; the tightest range wins when none does.
 */
function pickCompactRange(
  folded: SessionMessage[],
  viewed: SessionMessage[],
  baseKeepRecent: number,
  fit: number | undefined,
  summaryChars: number
): ReturnType<typeof selectCompactableClosedRange> {
  if (fit === undefined) return selectCompactableNonSummaryRange(folded, baseKeepRecent);
  const estimated = estimateMessageTokens(viewed);
  const summaryTokens = Math.ceil((HISTORICAL_SUMMARY_NOTICE.length + summaryChars) / 4);
  let tightest: ReturnType<typeof selectCompactableClosedRange> = null;
  for (const keepRecent of overflowKeepRecentLadder(baseKeepRecent)) {
    const range = selectCompactableNonSummaryRange(folded, keepRecent);
    if (!range || range.older.length === 0 || range.older.every((m) => m.key === 'compact-summary')) continue;
    tightest = range;
    const ids = new Set(range.older.map((message) => message.id));
    const projected = estimated - estimateMessageTokens(viewed.filter((message) => ids.has(message.id))) + summaryTokens;
    if (projected <= fit) return range;
  }
  return tightest;
}

/**
 * Canonical bot chats only. 50% of the model window is a structured summary;
 * 85% is a shorter hygiene pass. Both cut on a closed tool wave, prune large
 * old tool outputs before the summary call, and soft-archive the original span.
 * With `fitHistoryTokens` (hard overflow) the kept tail tightens step by step and
 * leftover oversized tool outputs are shortened until the history fits.
 */
async function compactCanonicalBot(
  host: CompactHost,
  context: RunContext,
  opts?: CompactOptions,
  continuationDepth = 0
): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
  const session = host.store.getSession(context.session.id) ?? context.session;
  const foldStarted = Date.now();
  const folded = host.store.foldMessages(session.id);
  void host.emitTrace(session.id, {
    kind: 'startup_phase',
    payload: {
      phase: 'compact_fold',
      durationMs: Date.now() - foldStarted,
      messageCount: folded.length,
      tier: 'bot'
    }
  });
  if (isToolWaveOpen(folded)) {
    void host.emitTrace(session.id, {
      kind: 'compact_skipped',
      payload: { reason: 'open_tool_wave', tier: 'bot' }
    });
    return {};
  }

  const viewed = await host.prepareMessagesForModel(session, folded);
  if (isSummaryCancelled(opts)) return {};
  const estimated = estimateMessageTokens(viewed);
  const actualAdapter = host.resolveContextAdapter?.(session) ?? host.resolveModelAdapter?.(session) ?? host.modelAdapter;
  const thresholds = resolveBotWindowBudget(
    host.store,
    adapterForWindowBudget(host.store, session.id, actualAdapter),
    host.turnShapeBySession.get(session.id)
  );
  const tier = selectBotCompactTier(estimated, thresholds, opts?.force === true);
  if (!tier) return {};

  const fit = opts?.fitHistoryTokens;
  if (opts?.pruneOnly) {
    return fit === undefined
      ? pruneOneLargeToolResult(host, session.id, opts)
      : pruneAndShrinkToFit(host, session, fit, true, opts);
  }
  return compactBotRange(host, context, {
    session, adapter: actualAdapter, tier, fit, thresholds, continuationDepth
  }, { folded, viewed, estimated }, opts);
}

type BotCompactResult = { replaced?: { startSeq: number; endSeq: number } };
type BotCompactRange = NonNullable<ReturnType<typeof pickCompactRange>>;

type BotCompactPass = {
  session: SessionRecord;
  adapter: ModelAdapter;
  tier: BotCompactTier;
  fit: number | undefined;
  thresholds: ReturnType<typeof resolveBotWindowBudget>;
  continuationDepth: number;
};

type BotCompactView = {
  folded: SessionMessage[];
  viewed: SessionMessage[];
  estimated: number;
};

async function compactBotRange(
  host: CompactHost,
  context: RunContext,
  pass: BotCompactPass,
  view: BotCompactView,
  opts?: CompactOptions
): Promise<BotCompactResult> {
  const { session, tier, fit, thresholds, continuationDepth } = pass;
  const { folded, viewed, estimated } = view;
  const baseKeepRecent = opts?.keepRecent ?? (tier === 'hygiene' ? BOT_HYGIENE_KEEP_RECENT : COMPACT_KEEP_RECENT);
  const summaryLimit = fitBoundedSummaryChars(compactSummaryMaxChars(process.env, thresholds.structuredTokens), fit);
  let activeFolded = folded;
  let activeViewed = viewed;
  let activeEstimated = estimated;
  let priorPruned: BotCompactResult | undefined;
  let range = pickCompactRange(activeFolded, activeViewed, baseKeepRecent, fit, summaryLimit);
  const lastUserSeq = activeFolded.findLast((m) => m.role === 'user' && typeof m.seq === 'number')?.seq;
  const rangeIsCurrentTurnOnly =
    range != null && lastUserSeq !== undefined && range.startSeq > lastUserSeq;
  if (rangeIsCurrentTurnOnly && nextPrunableToolResult(activeFolded) !== undefined) {
    priorPruned = fit === undefined
      ? await pruneOneLargeToolResult(host, session.id, opts)
      : await pruneAndShrinkToFit(host, session, fit, false, opts);
    if (fit === undefined) return priorPruned;
    if (isSummaryCancelled(opts)) return priorPruned;
    const postPruneFolded = host.store.foldMessages(session.id);
    const postPruneViewed = await host.prepareMessagesForModel(session, postPruneFolded);
    const postPruneEstimated = estimateMessageTokens(postPruneViewed);
    // If in-place pruning already satisfies a known `fit`, return without summarizing away Wave 1.
    // Otherwise (or on an undocumented upstream overflow whose real ceiling is unknown), fall through
    // to the summary fallback in this same compact call so the single retry reaches the minimal closed view.
    if (postPruneEstimated <= fit && !opts?.compactPostUserWaves) return priorPruned;
    activeFolded = postPruneFolded;
    activeViewed = postPruneViewed;
    activeEstimated = postPruneEstimated;
    range = pickCompactRange(activeFolded, activeViewed, baseKeepRecent, fit, summaryLimit);
  }
  if (!range || range.older.length === 0 || range.older.every((m) => m.key === 'compact-summary')) {
    if (priorPruned?.replaced) return priorPruned;
    return fit === undefined
      ? pruneOneLargeToolResult(host, session.id, opts)
      : pruneAndShrinkToFit(host, session, fit, false, opts);
  }

  const lastUserIdx = activeFolded.findLastIndex((m) => m.role === 'user' && typeof m.seq === 'number');
  // When compacting a span strictly before the protected latest user message under a hard `fit` target,
  // check whether a second closed span (current-turn tool waves) still exists after `latestUser`.
  // If so, allow Pass 1 to commit its prefix summary and immediately continue with Pass 2 on the
  // post-user tool span when the post-commit view still exceeds `fit`.
  const hasPostUserSpan =
    continuationDepth === 0 &&
    fit !== undefined &&
    lastUserIdx >= 0 &&
    lastUserSeq !== undefined &&
    range.endSeq < lastUserSeq &&
    Boolean(selectCompactableNonSummaryRange(activeFolded.slice(lastUserIdx), 1));
  return summarizeBotRange(host, context, pass, range, {
    summaryLimit,
    hasPostUserSpan,
    view: { folded: activeFolded, viewed: activeViewed, estimated: activeEstimated },
    priorPruned
  }, opts);
}

type SelectedBotRange = {
  summaryLimit: number;
  hasPostUserSpan: boolean;
  view: BotCompactView;
  priorPruned?: BotCompactResult;
};

function botSummaryLimits(
  host: CompactHost,
  sessionId: string,
  range: BotCompactRange,
  selected: SelectedBotRange,
  fit: number | undefined,
  opts?: CompactOptions
) {
  const { summaryLimit, hasPostUserSpan, view } = selected;
  const earliestSeq = earliestCompactedSeq(host, sessionId);
  const shortSource = shortContextSourcePointer(range.older, earliestSeq);
  const minStubChars = shortSource
    ? COMPACT_STUB_HEADER.length + 1 + shortSource.length
    : COMPACT_STUB_HEADER.length;
  let effectiveSummaryLimit = summaryLimit;
  let deferTightSummaryClamp = false;
  if (fit !== undefined) {
    const olderIds = new Set(range.older.map((m) => m.id));
    const keptTailForSummary = view.viewed.filter((m) => !olderIds.has(m.id) && m.key !== 'compact-summary');
    // Estimate the tail after ONLY strictly trailing tool outputs are reclaimed (mirroring
    // nextPrunableToolResult); never count unprunable middle tool waves as reclaimable.
    const postPruneTailTokens = estimateMessageTokens(simulateTrailingToolPrune(keptTailForSummary));
    if (hasPostUserSpan && (postPruneTailTokens > fit || opts?.compactPostUserWaves)) {
      deferTightSummaryClamp = true;
    } else {
      const summaryTokenRoom = Math.max(0, fit - postPruneTailTokens);
      // Even when the kept tail alone exceeds a guessed `fit` (`summaryTokenRoom === 0`), floor
      // `effectiveSummaryLimit` at `minStubChars` so the new summary commits as a minimal stub +
      // cumulative source pointer instead of returning `empty_summary` and abandoning compaction.
      effectiveSummaryLimit = Math.min(summaryLimit, Math.max(minStubChars, maxSummaryCharsForRoom(summaryTokenRoom)));
    }
  }

  return { earliestSeq, shortSource, minStubChars, effectiveSummaryLimit, deferTightSummaryClamp };
}

function retrySummaryInputBudget(
  host: CompactHost,
  sessionId: string,
  adapter: ModelAdapter,
  error: unknown,
  initialBudget: number | undefined,
  opts?: CompactOptions
): number | undefined {
  if (
    initialBudget === undefined ||
    !isContextOverflowError(error) ||
    isSummaryCancelled(opts) ||
    !renewBotSummaryLease(opts)
  ) return undefined;

  const reportedLimit = extractUpstreamContextLimit(error);
  if (reportedLimit !== undefined) {
    recordObservedUpstreamContextLimit(host.store, sessionId, adapter, reportedLimit);
  }
  const retryBudget = reportedLimit !== undefined
    ? Math.max(350, Math.floor(reportedLimit * 0.4))
    : Math.max(350, Math.min(1_024, Math.floor(initialBudget / 3)));
  return retryBudget < initialBudget ? retryBudget : undefined;
}

function renewBotSummaryLease(opts?: CompactOptions): boolean {
  return !opts?.renewSummaryLease || opts.renewSummaryLease();
}

function stripBotSummaryMediaSource(message: SessionMessage): SessionMessage {
  let changed = false;
  const parts = message.parts.map((part) => {
    if (part.type !== 'image' && part.type !== 'audio' && part.type !== 'video') return part;
    if (part.source === undefined) return part;
    const { source: _source, ...metadata } = part;
    changed = true;
    return metadata;
  });
  return changed ? { ...message, parts } : message;
}

function botSummaryInput(
  history: SessionMessage[],
  prior: string,
  cg: ContextGraphCompactionOutcome | null
) {
  const priorForSummary = cg?.applied ? stripContextGraphArtifactBlock(prior) : prior;
  const historyForPrune = cg?.applied ? applyPrunedEventsToMessages(history, cg.prunedEvents) : history;
  return {
    prior: priorForSummary,
    messages: pruneLargeToolOutputs(historyForPrune)
  };
}

function traceBotSummaryFailure(host: CompactHost, sessionId: string, tier: BotCompactTier, error: unknown): void {
  void host.emitTrace(sessionId, {
    kind: 'compact_skipped',
    payload: {
      reason: error instanceof CompactSummaryTimeout ? 'summary_timeout' : 'summary_failed',
      tier,
      overflow: isContextOverflowError(error),
      message: error instanceof Error ? error.message : String(error)
    }
  });
}

async function summarizeBotRange(
  host: CompactHost,
  context: RunContext,
  pass: BotCompactPass,
  range: BotCompactRange,
  selected: SelectedBotRange,
  opts?: CompactOptions
): Promise<BotCompactResult> {
  const { session, tier, fit, thresholds, adapter } = pass;
  const { priorPruned } = selected;
  const prunedOrEmpty = priorPruned ?? {};
  const limits = botSummaryLimits(host, session.id, range, selected, fit, opts);
  const { earliestSeq, effectiveSummaryLimit } = limits;
  const sourceSnapshot = JSON.stringify(range.older.map(m => [m.id, m.parts]));
  const deletionMeta = host.store.getSession(session.id)?.metadata ?? session.metadata;
  const priorRaw = host.store.getSession(session.id)?.summary?.trim() ?? session.summary?.trim() ?? '';
  const prior = scrubProjectionText(priorRaw, deletedFactKeysFrom(deletionMeta));
  const deletionNote = compactDeletionPrompt(deletionMeta).note;
  const rawBotHistory = botSummaryHistory(range.older, Boolean(prior))
    .map(stripBotSummaryMediaSource)
    .map((message) => ({
      ...message,
      parts: redactPartsForDeletedFacts(message.parts, deletionMeta)
    }));
  const availableForBody = Math.max(0, effectiveSummaryLimit - HISTORICAL_SUMMARY_NOTICE.length);
  const cgBudget = computeContextGraphBodyBudget(availableForBody, contextSourceNavigation(range.older, earliestSeq));
  const cg = await runContextGraphCompaction(host, session.id, rawBotHistory, cgBudget, opts?.summarySignal);
  if (isSummaryCancelled(opts)) return prunedOrEmpty;
  const summaryInput = botSummaryInput(rawBotHistory, prior, cg);
  const invokeSummarizer = async (inputBudgetTokens: number | undefined): Promise<string> => {
    const boundedInput =
      inputBudgetTokens !== undefined
        ? boundSummaryInput(summaryInput.messages, summaryInput.prior, inputBudgetTokens)
        : summaryInput;
    const instruction = [botCompactInstruction(tier, boundedInput.prior), deletionNote].filter(Boolean).join('\n');
    const pruned = boundedInput.messages;
    return summarizeWithinDeadline(host.store, session.id, async (signal) => adapter.completeText
      ? await adapter.completeText({
        system: [botCompactInstruction(tier), deletionNote, 'Summarize only the supplied history and still-valid previous summary. Do not include these summarization instructions, their output format, or this internal request as a user goal or constraint. Return the summary text only.'].filter(Boolean).join('\n'),
        user: JSON.stringify({ previousSummary: boundedInput.prior, history: pruned }),
        jsonMode: false,
        signal
      })
      : await adapter.summarizeMessages({
        agent: context.agent,
        messages: [...pruned, instructionMessage(session.id, instruction)],
        reason: `bot ${tier} compact session ${session.id}`
      }), opts?.summaryTimeoutMs, opts?.summarySignal);
  };
  const initialSummaryInputTokens = fit !== undefined ? Math.min(fit, thresholds.historyTokens) : undefined;
  if (!renewBotSummaryLease(opts)) return prunedOrEmpty;
  let summary: string;
  try {
    try {
      summary = await invokeSummarizer(initialSummaryInputTokens);
    } catch (firstError) {
      const retryBudget = retrySummaryInputBudget(host, session.id, adapter, firstError, initialSummaryInputTokens, opts);
      if (retryBudget === undefined) throw firstError;
      summary = await invokeSummarizer(retryBudget);
    }
  } catch (error) {
    if (isSummaryCancelled(opts)) return prunedOrEmpty;
    persistBotCompactLong(host, context, range.older);
    traceBotSummaryFailure(host, session.id, tier, error);
    if (fit === undefined) return prunedOrEmpty;
    if (!renewBotSummaryLease(opts)) return prunedOrEmpty;
    const fallback = await pruneAndShrinkToFit(host, session, fit, true, opts);
    if (fallback.replaced || priorPruned?.replaced || !isContextOverflowError(error)) {
      return fallback.replaced ? fallback : (priorPruned ?? fallback);
    }
    // Pure-text overflow where even the bounded summarizer overflowed and no tool results or
    // existing summaries can be pruned/shrunk: fall back to a local extractive summary so the
    // single overflow retry can still proceed.
    summary = shortCompactConclusion(range.older) || 'Earlier turns compacted.';
  }

  if (isSummaryCancelled(opts)) return prunedOrEmpty;
  const trimmed = summary.trim();
  if (!trimmed) return recoverEmptyBotSummary(host, context, pass, range, priorPruned, opts);

  const summaryWithArtifacts = finalizeSummaryWithContextGraph(trimmed, cg, cgBudget);
  const draft = formatBotSummary(summaryWithArtifacts, trimmed, range, limits, availableForBody, fit);
  if (!draft) {
    return recoverEmptyBotSummary(host, context, pass, range, priorPruned, opts, trimmed);
  }

  const prunedTailOriginals = publishBotSummary(
    host, session.id, range, { prior, snapshot: sourceSnapshot }, draft,
    fit === undefined ? undefined : { fit, limits, trimmed, view: selected.view }, opts
  );
  if (!prunedTailOriginals) return prunedOrEmpty;
  try { opts?.onAfterWalCommit?.(); } catch { /* fail-soft */ }
  return finishBotSummary(host, context, pass, range, trimmed, prunedTailOriginals, selected.hasPostUserSpan, opts);
}

function emptySummaryLongTerm(adapterName: string, trimmed?: string): string | undefined {
  return trimmed !== undefined && adapterName !== 'heuristic' ? trimmed : undefined;
}

function chooseFallbackResult(fallback: BotCompactResult, priorPruned: BotCompactResult | undefined): BotCompactResult {
  return fallback.replaced ? fallback : (priorPruned ?? fallback);
}

async function fallbackEmptyBotSummary(
  host: CompactHost,
  session: SessionRecord,
  fit: number,
  trimmed: string | undefined,
  priorPruned: BotCompactResult | undefined,
  opts?: CompactOptions
): Promise<BotCompactResult> {
  // The initial empty response follows the same lease check as a failed request.
  if (trimmed === undefined && !renewBotSummaryLease(opts)) return priorPruned ?? {};
  const fallback = await pruneAndShrinkToFit(host, session, fit, true, opts);
  return chooseFallbackResult(fallback, priorPruned);
}

async function recoverEmptyBotSummary(
  host: CompactHost,
  context: RunContext,
  pass: BotCompactPass,
  range: BotCompactRange,
  priorPruned: BotCompactResult | undefined,
  opts?: CompactOptions,
  trimmed?: string
): Promise<BotCompactResult> {
  const { adapter, session, fit, tier } = pass;
  persistBotCompactLong(host, context, range.older, emptySummaryLongTerm(adapter.name, trimmed));
  void host.emitTrace(session.id, {
    kind: 'compact_skipped',
    payload: { reason: 'empty_summary', tier }
  });
  if (fit === undefined) return priorPruned ?? {};
  return fallbackEmptyBotSummary(host, session, fit, trimmed, priorPruned, opts);
}

type BotSummaryDraft = { capped: string; summaryText: string };
type BotSummaryLimits = ReturnType<typeof botSummaryLimits>;

function formatBotSummary(
  summaryWithArtifacts: string,
  trimmed: string,
  range: BotCompactRange,
  limits: BotSummaryLimits,
  availableForBody: number,
  fit: number | undefined
): BotSummaryDraft | undefined {
  const { earliestSeq, shortSource, effectiveSummaryLimit } = limits;
  const bounded = boundedSourceSummary(summaryWithArtifacts, range.older, availableForBody, earliestSeq);
  const lostSourcePointer = Boolean(shortSource) && !bounded.text.includes(shortSource);
  const capped = bounded.summary;
  if (!capped.trim() || (fit !== undefined && lostSourcePointer)) {
    // A tight budget can leave room only for a stub and the cumulative source pointer.
    const stub = fit !== undefined
      ? fitSummaryTextToChars(trimmed, effectiveSummaryLimit, shortSource, range.older, earliestSeq)
      : undefined;
    if (stub) return stub;
    if (!capped.trim()) return undefined;
  }
  return { capped, summaryText: HISTORICAL_SUMMARY_NOTICE + bounded.text };
}

type BotSummaryFit = {
  fit: number;
  limits: BotSummaryLimits;
  trimmed: string;
  view: BotCompactView;
};

function publishBotSummary(
  host: CompactHost,
  sessionId: string,
  range: BotCompactRange,
  source: { prior: string; snapshot: string },
  draft: BotSummaryDraft,
  fitPlan: BotSummaryFit | undefined,
  opts: CompactOptions | undefined
): SessionMessage[] | undefined {
  host.store.db.exec('SAVEPOINT bot_summary_publish');
  try {
    const current = host.store.getSession(sessionId);
    const sourceIds = new Set(range.older.map(m => m.id));
    const liveFold = host.store.foldMessages(sessionId);
    const liveSource = liveFold.filter(m => sourceIds.has(m.id));
    if (
      isSummaryCancelled(opts) ||
      !current ||
      (current.summary?.trim() ?? '') !== source.prior ||
      JSON.stringify(liveSource.map(m => [m.id, m.parts])) !== source.snapshot
    ) {
      host.emitTrace(sessionId, { kind: 'compact_skipped', payload: { reason: 'stale_summary' } });
      host.store.db.exec('RELEASE bot_summary_publish');
      return undefined;
    }
    const { summary, originals: prunedTailOriginals } = fitPlan
      ? pruneTailForBotSummary(host, sessionId, range, { sourceIds, liveFold }, draft, fitPlan, opts)
      : { summary: draft, originals: [] };
    // Hide any earlier compact-summary outside range.startSeq..range.endSeq (e.g. when summarizing an active-turn
    // tool wave after the latest user message while a prior summary sits before that user message) so strictly one
    // rolled-up compact-summary remains active while session_messages still preserves earliestCompactedSeq.
    for (const priorSummary of host.store.foldMessages(sessionId)) {
      if (
        priorSummary.key === 'compact-summary' &&
        typeof priorSummary.seq === 'number' &&
        !sourceIds.has(priorSummary.id)
      ) {
        host.store.hideRange(sessionId, priorSummary.seq, priorSummary.seq);
      }
    }
    host.store.appendReplacement(sessionId, {
      startSeq: range.startSeq,
      endSeq: range.endSeq,
      role: 'assistant',
      parts: [textPart(summary.summaryText)],
      key: 'compact-summary'
    });
    host.store.updateSession(sessionId, { summary: summary.capped });
    host.store.db.exec('RELEASE bot_summary_publish');
    return prunedTailOriginals;
  } catch (error) {
    host.store.db.exec('ROLLBACK TO bot_summary_publish; RELEASE bot_summary_publish');
    throw error;
  }
}

function clearStaleWarmContact(host: CompactHost, sessionId: string, opts?: CompactOptions): void {
  try { invalidateStaleWarmContactSheet(host.store, sessionId, newTopicContactClear(opts)); } catch { /* fail-soft */ }
}

function clearContactAfterPlainCompact(
  host: CompactHost,
  sessionId: string,
  result: { didCompact?: boolean },
  opts?: CompactOptions
): void {
  if (!result.didCompact) return;
  clearStaleWarmContact(host, sessionId, opts);
}

/** `/new` compacts with this option shape from runtime, which this shard does not edit. */
function newTopicContactClear(opts?: CompactOptions): { force: true } | undefined {
  if (opts?.force !== true || opts.keepRecent !== 2) return undefined;
  if (opts.summaryTimeoutMs !== BOT_COMPRESSION_TIMEOUT_MS) return undefined;
  if (opts.thresholdOnly === true || opts.fitHistoryTokens !== undefined) return undefined;
  return { force: true };
}

function estimateTokensColdAware(
  host: CompactHost,
  messages: readonly { role: string; parts: SessionMessage['parts'] }[]
): number {
  const estimate = estimateMessageTokens as (
    input: readonly { role: string; parts: SessionMessage['parts'] }[],
    options?: { isColdImage?: (assetId: string) => boolean }
  ) => number;
  return estimate(messages, {
    isColdImage: (id) => host.store.getImageAsset(id)?.retentionTier === 'cold'
  });
}

/** Prune closed tool waves and clamp the draft inside the publish savepoint. */
function pruneTailForBotSummary(
  host: CompactHost,
  sessionId: string,
  range: BotCompactRange,
  source: { sourceIds: Set<string>; liveFold: SessionMessage[] },
  draft: BotSummaryDraft,
  fitPlan: BotSummaryFit,
  opts?: CompactOptions
): { summary: BotSummaryDraft; originals: SessionMessage[] } {
  const { fit, trimmed, limits, view } = fitPlan;
  const { sourceIds, liveFold } = source;
  const originals: SessionMessage[] = [];
  const { earliestSeq, shortSource, minStubChars, deferTightSummaryClamp } = limits;
  const { folded: activeFolded, estimated: activeEstimated } = view;
  let { capped, summaryText } = draft;
  const viewOverheadTokens = Math.max(0, activeEstimated - estimateTokensColdAware(host, activeFolded));
  const summaryMessageTokens = (text: string) =>
    estimateTokensColdAware(host, [{ role: 'assistant', parts: [textPart(text)] }]);
  let fullFold = liveFold;
  let tailFold = fullFold.filter((message) => !sourceIds.has(message.id) && message.key !== 'compact-summary');
  while (
    opts?.compactPostUserWaves ||
    estimateTokensColdAware(host, tailFold) + viewOverheadTokens + summaryMessageTokens(summaryText) > fit
  ) {
    const target = nextPrunableToolResult(tailFold);
    if (!target || !pruneToolMessagePreservingOrder(host, sessionId, fullFold, target)) break;
    originals.push(target);
    fullFold = host.store.foldMessages(sessionId);
    tailFold = fullFold.filter((message) => !sourceIds.has(message.id) && message.key !== 'compact-summary');
  }
  // Final pre-commit clamp against the actual post-prune tail so the committed view stays <= fit
  // (deferred only when Pass 2 will immediately roll up a remaining post-user tool span against `fit`).
  if (!deferTightSummaryClamp) {
    const actualRoomTokens = Math.max(0, fit - (estimateTokensColdAware(host, tailFold) + viewOverheadTokens));
    const targetChars = Math.max(minStubChars, maxSummaryCharsForRoom(actualRoomTokens));
    if (summaryText.length > targetChars && summaryMessageTokens(summaryText) > actualRoomTokens) {
      const fitted = fitSummaryTextToChars(
        trimmed,
        targetChars,
        shortSource,
        range.older,
        earliestSeq
      );
      if (fitted && fitted.summaryText.length < summaryText.length) {
        capped = fitted.capped;
        summaryText = fitted.summaryText;
      }
    }
  }
  return { summary: { capped, summaryText }, originals };
}

async function finishBotSummary(
  host: CompactHost,
  context: RunContext,
  pass: BotCompactPass,
  range: BotCompactRange,
  trimmed: string,
  prunedTailOriginals: SessionMessage[],
  hasPostUserSpan: boolean,
  opts?: CompactOptions
): Promise<BotCompactResult> {
  const { session, adapter, tier, fit, continuationDepth } = pass;
  clearStaleWarmContact(host, session.id, opts);
  // Renew the still-valid lease right after Pass 1 commits so post-commit archive/prepare
  // and any Pass 2 continuation on a post-user tool span never outlive the single 75s TTL.
  const leaseRenewedAfterPass1 =
    hasPostUserSpan && fit !== undefined
      ? renewBotSummaryLease(opts)
      : true;
  // WAL replacement is already committed; post-publish bookkeeping must never hide `{ replaced }`.
  try { persistBotCompactLong(host, context, range.older, adapter.name === 'heuristic' ? undefined : trimmed); } catch { /* fail-soft */ }
  try { await archiveMessages(host.stateDir, session.id, [...range.older, ...prunedTailOriginals]); } catch { /* fail-soft */ }
  try { noteCompact(host, session.id, { startSeq: range.startSeq, endSeq: range.endSeq }, tier); } catch { /* fail-soft */ }
  const committed = { replaced: { startSeq: range.startSeq, endSeq: range.endSeq } };
  if (
    hasPostUserSpan &&
    fit !== undefined &&
    leaseRenewedAfterPass1 &&
    !isSummaryCancelled(opts)
  ) {
    const freshSession = host.store.getSession(session.id) ?? session;
    const afterView = await host.prepareMessagesForModel(freshSession, host.store.foldMessages(session.id));
    if (
      (estimateMessageTokens(afterView) > fit || opts?.compactPostUserWaves) &&
      renewBotSummaryLease(opts)
    ) {
      const followUp = await compactCanonicalBot(
        host,
        { ...context, session: freshSession },
        opts,
        continuationDepth + 1
      );
      return followUp.replaced ? followUp : committed;
    }
  }
  return committed;
}

function sessionForDeletedFacts(session: SessionRecord): SessionRecord {
  const keys = deletedFactKeysFrom(session.metadata);
  if (keys.length === 0 || !session.summary) return session;
  return { ...session, summary: scrubProjectionText(session.summary, keys) };
}

function redactSummaryMessages(messages: SessionMessage[], metadata: SessionRecord['metadata']): SessionMessage[] {
  if (deletedFactKeysFrom(metadata).length === 0) return messages;
  return messages.map((message) => ({ ...message, parts: redactPartsForDeletedFacts(message.parts, metadata) }));
}

function instructionMessage(sessionId: string, text: string): SessionMessage {
  return {
    id: 'bot-compact-instruction',
    sessionId,
    role: 'system',
    parts: [textPart('Internal summarization instruction, not conversation history or a user request. Do not include this instruction in the summary.\n' + text)],
    createdAt: new Date(0).toISOString()
  };
}

function noteCompact(
  host: CompactHost,
  sessionId: string,
  replaced: { startSeq: number; endSeq: number },
  tier: BotCompactTier
): void {
  if (workingLogEnabled(process.env)) {
    appendWorkingLogEntry(workingLogPath(host.stateDir, sessionId), {
      kind: 'compact_anchor',
      content: `Compacted seq ${replaced.startSeq}-${replaced.endSeq} into a replace summary.`
    });
  }
  void host.emitTrace(sessionId, {
    kind: 'compact',
    payload: { replaced, pruned: false, didCompact: true, tier }
  });
  clearCompactSummaryStale(host.store, sessionId);
}

/** Index where trailing `compact-summary` replacement row(s) start in a WAL fold. */
function trailingSummaryStartIndex(folded: readonly SessionMessage[]): number {
  let end = folded.length;
  while (end > 0 && folded[end - 1]?.key === 'compact-summary' && typeof folded[end - 1]?.seq === 'number') {
    end -= 1;
  }
  return end;
}

/**
 * Oldest oversized tool result in the active turn (strictly after the last `user` message,
 * before any trailing `compact-summary`) when all tool waves are closed.
 * `pruneToolMessagePreservingOrder` atomically re-seats subsequent assistant/tool waves via
 * append-only `hide` + `replace`, so earlier closed waves in a multi-wave turn (e.g. wave 1
 * huge + wave 2 short) are shortened in place without touching the latest user message or
 * breaking contiguous `assistant(tool_call) -> tool(tool_result)` pairing.
 */
function nextPrunableToolResult(folded: readonly SessionMessage[]): (SessionMessage & { seq: number }) | undefined {
  if (isToolWaveOpen(folded as SessionMessage[])) return undefined;
  const effectiveEnd = trailingSummaryStartIndex(folded);
  let startAfterUser = 0;
  for (let index = effectiveEnd - 1; index >= 0; index -= 1) {
    if (folded[index]!.role === 'user') {
      startAfterUser = index + 1;
      break;
    }
  }
  for (let index = startAfterUser; index < effectiveEnd; index += 1) {
    const message = folded[index]!;
    if (typeof message.seq !== 'number' || message.role !== 'tool') continue;
    const pruned = pruneLargeToolOutputs([message])[0] ?? message;
    if (pruned !== message) return message as SessionMessage & { seq: number };
  }
  return undefined;
}

/**
 * Replaces `target` with its pruned tool output and atomically re-seats any subsequent
 * assistant/tool messages before trailing `compact-summary` via append-only `hide` + `replace`
 * ops so WAL fold keeps exact contiguous tool pairing without duplicating raw `append` rows.
 * Must run inside an active SQLite savepoint.
 */
function pruneToolMessagePreservingOrder(
  host: CompactHost,
  sessionId: string,
  liveFold: readonly SessionMessage[],
  target: SessionMessage & { seq: number }
): boolean {
  const pruned = pruneLargeToolOutputs([target])[0] ?? target;
  if (pruned === target) return false;
  const effectiveEnd = trailingSummaryStartIndex(liveFold);
  const targetIndex = liveFold.findIndex((m) => m.seq === target.seq);
  if (targetIndex < 0 || targetIndex >= effectiveEnd) return false;
  const suffix = liveFold
    .slice(targetIndex + 1, effectiveEnd)
    .filter((m): m is SessionMessage & { seq: number } => typeof m.seq === 'number');
  host.store.appendReplacement(sessionId, {
    startSeq: target.seq,
    endSeq: target.seq,
    role: target.role,
    parts: pruned.parts
  });
  for (const msg of suffix) {
    host.store.hideRange(sessionId, msg.seq, msg.seq);
  }
  for (const msg of suffix) {
    host.store.appendReplacement(sessionId, {
      startSeq: msg.seq,
      endSeq: msg.seq,
      role: msg.role,
      parts: msg.parts,
      key: msg.key
    });
  }
  return true;
}

/**
 * Atomically verifies cancellation/lease, re-reads live fold, prunes one oversized
 * closed tool result in the active turn while preserving wave order, and re-seats any
 * trailing compact-summary inside a SQLite savepoint so WAL fold keeps contiguous tool pairing.
 */
function pruneOneTrailingToolResultAtomic(
  host: CompactHost,
  sessionId: string,
  opts?: Pick<CompactOptions, 'summarySignal' | 'summaryIsCurrent'>
): (SessionMessage & { seq: number }) | undefined {
  host.store.db.exec('SAVEPOINT bot_prune_tool');
  try {
    if (opts?.summarySignal?.aborted || opts?.summaryIsCurrent?.() === false) {
      host.store.db.exec('RELEASE bot_prune_tool');
      return undefined;
    }
    const liveFold = host.store.foldMessages(sessionId);
    const target = nextPrunableToolResult(liveFold);
    if (!target || !pruneToolMessagePreservingOrder(host, sessionId, liveFold, target)) {
      host.store.db.exec('RELEASE bot_prune_tool');
      return undefined;
    }
    const trailingSummaries = liveFold.slice(trailingSummaryStartIndex(liveFold));
    for (const summary of trailingSummaries) {
      if (typeof summary.seq !== 'number') continue;
      const row = host.store.db
        .prepare('SELECT surface_op, replaces_start, replaces_end FROM session_messages WHERE session_id = ? AND seq = ?')
        .get(sessionId, summary.seq) as { surface_op?: unknown; replaces_start?: unknown; replaces_end?: unknown } | undefined;
      const startSeq =
        row?.surface_op === 'replace' && typeof row.replaces_start === 'number' && Number.isInteger(row.replaces_start)
          ? row.replaces_start
          : summary.seq;
      const endSeq =
        row?.surface_op === 'replace' && typeof row.replaces_end === 'number' && Number.isInteger(row.replaces_end)
          ? row.replaces_end
          : summary.seq;
      host.store.appendReplacement(sessionId, {
        startSeq,
        endSeq,
        role: summary.role,
        parts: summary.parts,
        key: 'compact-summary'
      });
    }
    host.store.db.exec('RELEASE bot_prune_tool');
    return target;
  } catch (error) {
    host.store.db.exec('ROLLBACK TO bot_prune_tool; RELEASE bot_prune_tool');
    throw error;
  }
}

/**
 * Closed-wave fallback when no prefix can be summarized: shorten oversized
 * trailing tool outputs from oldest to newest until the model view fits, archiving each original.
 */
async function pruneToolResultsToFit(
  host: CompactHost,
  session: SessionRecord,
  fit: number,
  quiet = false,
  opts?: Pick<CompactOptions, 'summarySignal' | 'summaryIsCurrent' | 'onAfterWalCommit' | 'compactPostUserWaves'>
): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
  const prePruneFold = host.store.foldMessages(session.id);
  const originals: Array<SessionMessage & { seq: number }> = [];
  for (;;) {
    if (opts?.summarySignal?.aborted || opts?.summaryIsCurrent?.() === false) break;
    const current = host.store.foldMessages(session.id);
    if (!opts?.compactPostUserWaves && estimateMessageTokens(await host.prepareMessagesForModel(session, current)) <= fit) break;
    const target = pruneOneTrailingToolResultAtomic(host, session.id, opts);
    if (!target) break;
    originals.push(target);
    // Capture post-commit WAL state immediately after each SQLite commit, before the next await.
    try { opts?.onAfterWalCommit?.(); } catch { /* fail-soft */ }
  }
  if (originals.length === 0) {
    if (!quiet) void host.emitTrace(session.id, { kind: 'compact_skipped', payload: { reason: 'no_closed_range', tier: 'bot' } });
    return {};
  }
  // WAL replacement is already committed; archive/trace failures must never hide `{ replaced }`.
  try { await archiveMessages(host.stateDir, session.id, originals); } catch { /* fail-soft */ }
  try {
    await ingestBotPrunedToolResults({
      store: host.store,
      sessionId: session.id,
      contextMessages: prePruneFold,
      prunedMessages: originals,
      signal: opts?.summarySignal,
      emitTrace: (sid, ev) => host.emitTrace(sid, ev)
    });
  } catch { /* fail-soft */ }
  const replaced = { startSeq: originals[0]!.seq, endSeq: originals[originals.length - 1]!.seq };
  try {
    void host.emitTrace(session.id, {
      kind: 'compact',
      payload: { replaced, pruned: true, didCompact: false, tier: 'bot', prunedResults: originals.length }
    });
  } catch { /* fail-soft */ }
  return { replaced };
}

/** Closed-wave fallback when no prefix can be summarized: shorten one trailing tool output without crossing non-tool messages. */
async function pruneOneLargeToolResult(
  host: CompactHost,
  sessionId: string,
  opts?: Pick<CompactOptions, 'summarySignal' | 'summaryIsCurrent' | 'onAfterWalCommit'>
): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
  const prePruneFold = host.store.foldMessages(sessionId);
  const prunable = pruneOneTrailingToolResultAtomic(host, sessionId, opts);
  if (!prunable) {
    void host.emitTrace(sessionId, {
      kind: 'compact_skipped',
      payload: { reason: 'no_closed_range', tier: 'bot' }
    });
    return {};
  }
  try { opts?.onAfterWalCommit?.(); } catch { /* fail-soft */ }
  try { await archiveMessages(host.stateDir, sessionId, [prunable]); } catch { /* fail-soft */ }
  try {
    await ingestBotPrunedToolResults({
      store: host.store,
      sessionId,
      contextMessages: prePruneFold,
      prunedMessages: [prunable],
      signal: opts?.summarySignal,
      emitTrace: (sid, ev) => host.emitTrace(sid, ev)
    });
  } catch { /* fail-soft */ }
  try {
    void host.emitTrace(sessionId, {
      kind: 'compact',
      payload: {
        replaced: { startSeq: prunable.seq, endSeq: prunable.seq },
        pruned: true,
        didCompact: false,
        tier: 'bot'
      }
    });
  } catch { /* fail-soft */ }
  return { replaced: { startSeq: prunable.seq, endSeq: prunable.seq } };
}

const COMPACT_STUB_HEADER = '[Earlier turns compacted; use history_search]';

function shortContextSourcePointer(messages: readonly SessionMessage[], earliestSeq?: number): string {
  const full = contextSourceNavigation(messages, earliestSeq);
  const first = full.split('. ')[0];
  return first ? `${first}.` : '';
}

/** Exact maximum character budget for one assistant summary message to estimate <= `roomTokens`. */
function maxSummaryCharsForRoom(roomTokens: number): number {
  return roomTokens <= 4 ? 0 : (roomTokens - 4) * 4;
}

function fitFullNoticeSummary(
  cleanBody: string,
  limit: number,
  shortSource: string,
  spanMessages?: readonly SessionMessage[],
  earliestSeq?: number
): { capped: string; summaryText: string } | undefined {
  if (spanMessages && spanMessages.length > 0) {
    const bounded = boundedSourceSummary(
      cleanBody,
      spanMessages,
      limit - HISTORICAL_SUMMARY_NOTICE.length,
      earliestSeq
    );
    const hasPointer = !shortSource || bounded.text.includes(shortSource);
    if (bounded.summary.trim() && hasPointer && HISTORICAL_SUMMARY_NOTICE.length + bounded.text.length <= limit) {
      return { capped: bounded.summary, summaryText: HISTORICAL_SUMMARY_NOTICE + bounded.text };
    }
  }
  if (!shortSource) {
    const capped = clipWithEllipsis(cleanBody, limit - HISTORICAL_SUMMARY_NOTICE.length);
    return { capped, summaryText: HISTORICAL_SUMMARY_NOTICE + capped };
  }
  return undefined;
}

function fitShortSourceStub(
  cleanBody: string,
  limit: number,
  shortSource: string
): { capped: string; summaryText: string } | undefined {
  const stubWithSource = `${COMPACT_STUB_HEADER}\n${shortSource}`;
  const compactWithSource = `[${shortSource} Use history_search]`;
  if (limit >= stubWithSource.length + 14) {
    const bodyRoom = limit - COMPACT_STUB_HEADER.length - 1 - shortSource.length - 2;
    const capped = clipWithEllipsis(cleanBody, bodyRoom);
    return { capped, summaryText: `${COMPACT_STUB_HEADER}\n${capped}\n\n${shortSource}` };
  }
  if (limit >= stubWithSource.length) {
    return { capped: 'Earlier history compacted.', summaryText: stubWithSource };
  }
  if (limit >= compactWithSource.length) {
    return { capped: 'Earlier history compacted.', summaryText: compactWithSource };
  }
  if (limit >= shortSource.length) {
    return { capped: 'Earlier history compacted.', summaryText: shortSource };
  }
  return undefined;
}

/** Strict-length summary formatter (`summaryText.length <= maxChars`) for tight fit targets. */
function fitSummaryTextToChars(
  body: string,
  maxChars: number,
  shortSource = '',
  spanMessages?: readonly SessionMessage[],
  earliestSeq?: number
): { capped: string; summaryText: string } | undefined {
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit < COMPACT_STUB_HEADER.length) return undefined;
  const cleanBody = body.trim() || 'Earlier history compacted.';
  const fullNoticeMin = HISTORICAL_SUMMARY_NOTICE.length + (shortSource ? shortSource.length + 18 : 32);
  if (limit >= fullNoticeMin) {
    const full = fitFullNoticeSummary(cleanBody, limit, shortSource, spanMessages, earliestSeq);
    if (full) return full;
  }
  if (shortSource) {
    const stub = fitShortSourceStub(cleanBody, limit, shortSource);
    if (stub) return stub;
  }
  if (limit >= COMPACT_STUB_HEADER.length + 13) {
    const capped = clipWithEllipsis(cleanBody, limit - COMPACT_STUB_HEADER.length - 1);
    return { capped, summaryText: `${COMPACT_STUB_HEADER}\n${capped}` };
  }
  return { capped: 'Earlier history compacted.', summaryText: COMPACT_STUB_HEADER };
}

/** Mirrors `nextPrunableToolResult`: prunes all oversized closed tool results after the latest user message. */
export function simulateTrailingToolPrune(messages: readonly SessionMessage[]): SessionMessage[] {
  if (isToolWaveOpen(messages as SessionMessage[])) return [...messages];
  const effectiveEnd = trailingSummaryStartIndex(messages);
  let startAfterUser = 0;
  for (let index = effectiveEnd - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') {
      startAfterUser = index + 1;
      break;
    }
  }
  return messages.map((message, index) =>
    index >= startAfterUser && index < effectiveEnd && message.role === 'tool' && typeof message.seq === 'number'
      ? (pruneLargeToolOutputs([message])[0] ?? message)
      : message
  );
}

async function pruneAndShrinkToFit(
  host: CompactHost,
  session: SessionRecord,
  fit: number,
  quiet: boolean,
  opts?: Pick<CompactOptions, 'summarySignal' | 'summaryIsCurrent' | 'onAfterWalCommit' | 'compactPostUserWaves'>
): Promise<{ replaced?: { startSeq: number; endSeq: number } }> {
  const pruned = await pruneToolResultsToFit(host, session, fit, quiet, opts);
  const afterView = await host.prepareMessagesForModel(session, host.store.foldMessages(session.id));
  const shrinkFit = opts?.compactPostUserWaves
    ? Math.min(fit, estimateMessageTokens(afterView.filter((m) => m.key !== 'compact-summary')) + Math.floor(OVERFLOW_SUMMARY_CHARS / 4))
    : fit;
  if (estimateMessageTokens(afterView) <= shrinkFit) return pruned;
  const shrunk = shrinkExistingCompactSummaryToFit(host, session, afterView, shrinkFit, opts);
  return shrunk.replaced ? shrunk : pruned;
}

/**
 * When no further raw turns remain to summarize (or an existing background compact-summary
 * itself pushes the kept tail over `fit`), tighten the existing compact-summary in place
 * while preserving its replaced sequence range.
 */
function shrinkExistingCompactSummaryToFit(
  host: CompactHost,
  session: SessionRecord,
  viewed: readonly SessionMessage[],
  fit: number,
  opts?: Pick<CompactOptions, 'summarySignal' | 'summaryIsCurrent' | 'onAfterWalCommit'>
): { replaced?: { startSeq: number; endSeq: number } } {
  const keptWithoutSummary = viewed.filter((m) => m.key !== 'compact-summary');
  const summaryTokenRoom = Math.max(0, fit - estimateMessageTokens(keptWithoutSummary));
  const roomChars = maxSummaryCharsForRoom(summaryTokenRoom);

  host.store.db.exec('SAVEPOINT bot_summary_shrink');
  let replaced: { startSeq: number; endSeq: number } | undefined;
  try {
    if (opts?.summarySignal?.aborted || opts?.summaryIsCurrent?.() === false) {
      host.store.db.exec('RELEASE bot_summary_shrink');
      return {};
    }
    const liveFold = host.store.foldMessages(session.id);
    const existing = liveFold.findLast((m) => m.key === 'compact-summary' && typeof m.seq === 'number');
    if (!existing || typeof existing.seq !== 'number') {
      host.store.db.exec('RELEASE bot_summary_shrink');
      return {};
    }
    const currentText = existing.parts
      .filter((p): p is Extract<SessionMessage['parts'][number], { type: 'text' }> => p.type === 'text')
      .map((p) => p.text)
      .join('\n');
    const row = host.store.db
      .prepare('SELECT surface_op, replaces_start, replaces_end FROM session_messages WHERE session_id = ? AND seq = ?')
      .get(session.id, existing.seq) as { surface_op?: unknown; replaces_start?: unknown; replaces_end?: unknown } | undefined;
    const startSeq =
      row?.surface_op === 'replace' && typeof row.replaces_start === 'number' && Number.isInteger(row.replaces_start)
        ? row.replaces_start
        : existing.seq;
    const endSeq =
      row?.surface_op === 'replace' && typeof row.replaces_end === 'number' && Number.isInteger(row.replaces_end)
        ? row.replaces_end
        : existing.seq;
    const rawBody = currentText.startsWith(HISTORICAL_SUMMARY_NOTICE)
      ? currentText.slice(HISTORICAL_SUMMARY_NOTICE.length).trim()
      : currentText.replace(/^\[(?:Earlier turns compacted|History source:)[^\]]*\]\s*/, '').trim();
    // Strip any prior trailing History source footer so boundedSourceSummary / fitSummaryTextToChars re-attaches one intact cumulative pointer.
    const proseBody =
      rawBody.replace(/(?:^|\n\n?)History source: retained original messages [\s\S]*$/, '').trim() ||
      session.summary?.trim() ||
      'Earlier history compacted.';
    const earliestSeq = earliestCompactedSeq(host, session.id);
    const spanAnchors: SessionMessage[] = [
      { ...existing, seq: startSeq, parts: [] },
      { ...existing, seq: endSeq, parts: [] }
    ];
    const shortSource = shortContextSourcePointer(spanAnchors, earliestSeq);
    const minStubChars = shortSource
      ? COMPACT_STUB_HEADER.length + 1 + shortSource.length
      : COMPACT_STUB_HEADER.length;
    // Even when the kept tail alone exceeds a guessed `fit` (making `roomChars === 0`),
    // shrink an oversized existing summary down to the minimal stub + cumulative source pointer
    // instead of bailing out and leaving thousands of summary tokens intact.
    const maxSummaryChars = Math.max(roomChars, minStubChars);
    if (currentText.length <= maxSummaryChars) {
      host.store.db.exec('RELEASE bot_summary_shrink');
      return {};
    }
    const fitted = fitSummaryTextToChars(proseBody, maxSummaryChars, shortSource, spanAnchors, earliestSeq);
    if (!fitted) {
      host.store.db.exec('RELEASE bot_summary_shrink');
      return {};
    }
    const shorterBody = fitted.capped;
    const shorterText = fitted.summaryText;
    if (shorterText.length >= currentText.length) {
      host.store.db.exec('RELEASE bot_summary_shrink');
      return {};
    }
    host.store.appendReplacement(session.id, {
      startSeq,
      endSeq,
      role: 'assistant',
      parts: [textPart(shorterText)],
      key: 'compact-summary'
    });
    host.store.updateSession(session.id, { summary: shorterBody });
    host.store.db.exec('RELEASE bot_summary_shrink');
    replaced = { startSeq, endSeq };
  } catch (error) {
    host.store.db.exec('ROLLBACK TO bot_summary_shrink; RELEASE bot_summary_shrink');
    throw error;
  }
  if (replaced) {
    try { opts?.onAfterWalCommit?.(); } catch { /* fail-soft */ }
  }
  return replaced ? { replaced } : {};
}
