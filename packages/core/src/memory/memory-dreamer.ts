/**
 * Dreamer — after curator accept, distill facts + journal. Throttled, never blocks the loop.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../logger.js';
import { isJournalLineSuppressed, suppressedFactKeysForScope } from './deletion-suppression.js';
import { isMemoryContextAppendixText } from './memory-gate.js';
import { extractDialogueFacts, type DialogueExtractFact } from './memory-dialogue-extract.js';
import { resolveMemorySettings } from './memory-settings.js';
import { saveSemanticFact } from './memory-writer.js';
import type { AgentMemoryStore } from './store.js';
import type { AgentMemory, MemoryDreamRun } from './types.js';

const log = createLogger('memory-dreamer');

export const DREAM_MIN_MESSAGES = 3;
export const DREAM_THROTTLE_MS = 15 * 60 * 1000;

const lastAutoDreamAt = new Map<string, number>();
const activeDreamRuns = new Set<string>();

export interface DreamDialogueTurn {
  userText: string;
  assistantText?: string;
  sourceRefs?: AgentMemory['sourceRefs'];
}

export type DreamNowResult = 'processed' | 'skipped' | 'throttled' | 'no_user' | 'error';

interface DreamScope {
  tenantId?: string;
  agentId?: string;
}

/** A user's shared pool, each tenant, and each Bot have independent daily runs. */
export function dreamRunKey(userId: string, scope: DreamScope = {}): string {
  const parts = [encodeURIComponent(userId.trim())];
  const tenantId = scope.tenantId?.trim();
  const agentId = scope.agentId?.trim();
  if (tenantId) parts.push(`tenant:${encodeURIComponent(tenantId)}`);
  if (agentId) parts.push(`bot:${encodeURIComponent(agentId)}`);
  return parts.join('::');
}

function journalPathComponent(id: string): string {
  // Escape traversal and uppercase letters, including on case-insensitive volumes.
  return encodeURIComponent(id).replace(/%[0-9A-F]{2}|[A-Z.*]/g, part =>
    part.startsWith('%') ? part : `%${part.charCodeAt(0).toString(16)}`
  );
}

export const DREAM_SCOPE_MARKER_RE = /^<!-- dream-scope: tenant=([^\s]*) -->\r?$/m;

export function formatDreamScopeMarker(tenantId?: string): string {
  return `<!-- dream-scope: tenant=${encodeURIComponent(tenantId?.trim() ?? '')} -->`;
}

export function memoryJournalDirectory(stateDir: string, userId: string, scope: DreamScope = {}): string {
  const parts = [stateDir, 'memory-journals', journalPathComponent(userId.trim())];
  const tenantId = scope.tenantId?.trim();
  const agentId = scope.agentId?.trim();
  if (tenantId) parts.push(`tenant-${journalPathComponent(tenantId)}`);
  if (agentId) parts.push('bots', journalPathComponent(agentId));
  return join(...parts);
}

export function clearDreamThrottleForTest(): void {
  lastAutoDreamAt.clear();
  activeDreamRuns.clear();
}

function dreamDialogueTurns(messagesText: string): DreamDialogueTurn[] {
  const segments = messagesText.split(/^(user|assistant):[ \t]*/gim);
  if (segments.length === 1) {
    return messagesText && !isMemoryContextAppendixText(messagesText) ? [{ userText: messagesText }] : [];
  }

  const turns: Array<{ userText: string; assistantText?: string }> = [];
  for (let i = 1; i < segments.length; i += 2) {
    if (segments[i]?.toLowerCase() !== 'user') continue;
    const userText = segments[i + 1]?.trim();
    if (!userText || isMemoryContextAppendixText(userText)) continue;
    const assistantText = segments[i + 2]?.toLowerCase() === 'assistant' ? segments[i + 3]?.trim() : undefined;
    turns.push({ userText, assistantText });
  }
  return turns;
}

interface DreamNowInput {
  store: AgentMemoryStore;
  userId: string;
  tenantId?: string;
  sessionId?: string;
  messagesText?: string;
  turns?: DreamDialogueTurn[];
  sourceRefs?: AgentMemory['sourceRefs'];
  settingsStore?: { getDaemonControl?(key: string): unknown };
  stateDir?: string;
  /** When false, skip persisting unindexed plain-text journals to both disk and SQLite (used for shared domains). */
  persistJournal?: boolean;
  force?: boolean;
  /** Bot namespace. Omit to keep distilled facts on shared user.memory. */
  agentId?: string;
  completeText?: (input: { system: string; user: string }) => Promise<string> | undefined;
}

type DreamFactScope = DreamScope & { userId: string };

function dreamTurns(input: DreamNowInput): DreamDialogueTurn[] {
  return input.turns
    ? input.turns.filter((turn) => Boolean(turn.userText?.trim()) && !isMemoryContextAppendixText(turn.userText))
    : dreamDialogueTurns((input.messagesText || '').trim());
}

function writeDreamFact(
  store: AgentMemoryStore,
  run: MemoryDreamRun,
  stillOwnsRun: () => boolean,
  writeFact: () => ReturnType<typeof saveSemanticFact>
) {
  if (typeof store.runIfDreamRunActive === 'function') return store.runIfDreamRunActive(run.id, writeFact);
  if (stillOwnsRun()) return { active: true as const, value: writeFact() };
  return { active: false as const };
}

function unsuppressedDreamFacts(store: AgentMemoryStore, scope: DreamFactScope, facts: DialogueExtractFact[]): DialogueExtractFact[] {
  const suppressedAtFinish = suppressedFactKeysForScope(store, scope);
  return facts.filter((fact) => {
    if (isJournalLineSuppressed(`- (${fact.category}) ${fact.content}`, suppressedAtFinish)) return false;
    if (typeof store.findSuppression !== 'function') return true;
    return !store.findSuppression(
      { ...scope, scope: 'user.memory', value: fact.content },
      { matchSubstrings: true }
    );
  });
}

function finishDream(
  input: DreamNowInput,
  scope: DreamFactScope,
  run: MemoryDreamRun,
  date: string,
  written: DialogueExtractFact[]
): boolean {
  const allowJournal = input.persistJournal !== false;
  // A fact written on an earlier turn may have been deleted during a later turn's extraction.
  const activeFacts = unsuppressedDreamFacts(input.store, scope, written);
  const lines = activeFacts.map(fact => `- (${fact.category}) ${fact.content}`);
  const journal = allowJournal
    ? `# 梦境日记 ${date}\n${formatDreamScopeMarker(scope.tenantId)}\n\n${lines.join('\n') || '（无可蒸馏事实）'}\n`
    : undefined;
  // Commit completion ownership in SQLite before touching disk so a displaced runner cannot clobber files.
  const finalized = input.store.finishDreamRun(run.id, {
    status: 'completed',
    factsCount: activeFacts.length,
    summary: `distilled ${activeFacts.length} facts`,
    journal
  });
  if (finalized === false) return false;
  if (journal && input.stateDir) {
    try {
      const dir = memoryJournalDirectory(input.stateDir, scope.userId, scope);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${date}.md`), journal, 'utf8');
    } catch {
      /* fail-soft */
    }
  }
  return true;
}

export async function dreamNowForUser(input: DreamNowInput): Promise<DreamNowResult> {
  const settings = resolveMemorySettings(input.settingsStore);
  if (!settings.dreamerEnabled && !input.force) return 'skipped';

  const userId = (input.userId || '').trim();
  if (!userId) return 'no_user';

  const agentId = input.agentId?.trim() || undefined;
  const tenantId = input.tenantId?.trim() || undefined;
  const scope = { userId, agentId, tenantId };
  const runKey = dreamRunKey(userId, scope);

  if (!input.force) {
    const last = lastAutoDreamAt.get(runKey) || 0;
    if (Date.now() - last < DREAM_THROTTLE_MS) return 'throttled';
  }

  const turns = dreamTurns(input);
  if (!input.force && turns.length < DREAM_MIN_MESSAGES) return 'skipped';

  const date = new Date().toISOString().slice(0, 10);
  return processDreamRun(input, scope, turns, runKey, date);
}

async function processDreamRun(
  input: DreamNowInput,
  scope: DreamFactScope,
  turns: DreamDialogueTurn[],
  runKey: string,
  date: string
): Promise<DreamNowResult> {
  const { tenantId } = scope;
  const activeKey = `${runKey}::${tenantId ?? ''}::${date}`;
  if (activeDreamRuns.has(activeKey)) return 'skipped';
  activeDreamRuns.add(activeKey);
  let run: MemoryDreamRun | null = null;
  const stillOwnsRun = (): boolean =>
    Boolean(run) &&
    (typeof input.store.getDreamRun !== 'function' || input.store.getDreamRun(run!.id)?.status === 'running');
  try {
    run = input.store.claimDreamRun({ userId: runKey, tenantId, dreamDate: date, force: input.force });
    if (!run) return 'skipped';

    const semanticStore = input.store.forSemanticWrites(scope.tenantId);
    const written = new Map<string, DialogueExtractFact>();
    for (const turn of turns) {
      if (!stillOwnsRun()) return 'skipped';
      const facts = await extractDialogueFacts({
        userText: turn.userText,
        assistantText: turn.assistantText,
        completeText: input.completeText
      });
      if (!stillOwnsRun()) return 'skipped';
      for (const fact of facts) {
        if (written.has(fact.content)) continue;
        const guarded = writeDreamFact(input.store, run, stillOwnsRun, () => saveSemanticFact(semanticStore, {
          ...scope,
          sessionId: input.sessionId,
          category: fact.category,
          content: fact.content,
          importance: fact.importance,
          source: 'dream',
          sourceRefs: turn.sourceRefs ?? input.sourceRefs
        }));
        if (!guarded.active) return 'skipped';
        if (guarded.value) written.set(fact.content, fact);
      }
    }
    if (!stillOwnsRun()) return 'skipped';
    if (!finishDream(input, scope, run, date, Array.from(written.values()))) return 'skipped';
    lastAutoDreamAt.set(runKey, Date.now());
    return 'processed';
  } catch (e) {
    log.warn(`dreamNow failed: ${e instanceof Error ? e.message : String(e)}`);
    try {
      if (run && stillOwnsRun()) {
        input.store.finishDreamRun(run.id, { status: 'error', factsCount: 0, summary: String(e) });
      }
    } catch {
      /* noop */
    }
    return 'error';
  } finally {
    activeDreamRuns.delete(activeKey);
  }
}

export function latestDreamRun(store: AgentMemoryStore, runKey: string, tenantId?: string | null): MemoryDreamRun | null {
  return store.latestDreamRun(runKey, tenantId);
}
