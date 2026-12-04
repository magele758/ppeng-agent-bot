/**
 * Dreamer — after curator accept, distill facts + journal. Throttled, never blocks the loop.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../logger.js';
import { isSystemTemplateContent } from './memory-gate.js';
import { extractDialogueFacts } from './memory-dialogue-extract.js';
import { resolveMemorySettings } from './memory-settings.js';
import { saveSemanticFact } from './memory-writer.js';
import type { AgentMemoryStore } from './store.js';
import type { MemoryDreamRun } from './types.js';

const log = createLogger('memory-dreamer');

export const DREAM_MIN_MESSAGES = 3;
export const DREAM_THROTTLE_MS = 15 * 60 * 1000;

const lastAutoDreamAt = new Map<string, number>();

export type DreamNowResult = 'processed' | 'skipped' | 'throttled' | 'no_user' | 'error';

export function clearDreamThrottleForTest(): void {
  lastAutoDreamAt.clear();
}

function dreamDialogue(text: string): { userTurns: string[]; assistantText: string } {
  const messages = text.split(/\r?\n(?=(?:user|assistant):)/i);
  const userTurns = messages
    .filter((message) => /^user:/i.test(message))
    .map((message) => message.replace(/^user:[ \t]*/i, '').trim())
    .filter(Boolean);
  const assistantText = messages
    .filter((message) => /^assistant:/i.test(message))
    .map((message) => message.replace(/^assistant:[ \t]*/i, '').trim())
    .join('\n');
  return { userTurns, assistantText };
}

/** Scoped key for memory_dream_runs (UNIQUE on user_id + dream_date) and auto-dream throttling. */
export function dreamRunKey(userId: string, opts?: { tenantId?: string; agentId?: string }): string {
  const uid = (userId || '').trim();
  const tid = opts?.tenantId?.trim() || '';
  const bid = opts?.agentId?.trim() || '';
  let key = tid ? `${uid}::tenant:${tid}` : uid;
  if (bid) key = `${key}::bot:${bid}`;
  return key;
}

export async function dreamNowForUser(input: {
  store: AgentMemoryStore;
  userId: string;
  tenantId?: string;
  messagesText?: string;
  settingsStore?: { getDaemonControl?(key: string): unknown };
  stateDir?: string;
  force?: boolean;
  /** Bot namespace. Omit to keep distilled facts on shared user.memory. */
  agentId?: string;
  completeText?: (input: { system: string; user: string }) => Promise<string>;
}): Promise<DreamNowResult> {
  const settings = resolveMemorySettings(input.settingsStore);
  if (!settings.dreamerEnabled && !input.force) return 'skipped';

  const userId = (input.userId || '').trim();
  if (!userId) return 'no_user';

  const botAgentId = input.agentId?.trim() || undefined;
  const tenantId = input.tenantId?.trim() || undefined;
  // Tenants and bots dream on their own clock so neither can consume another scope's daily run.
  const runKey = dreamRunKey(userId, { tenantId, agentId: botAgentId });

  if (!input.force) {
    const last = lastAutoDreamAt.get(runKey) || 0;
    if (Date.now() - last < DREAM_THROTTLE_MS) return 'throttled';
  }

  const text = (input.messagesText || '').trim();
  const { userTurns, assistantText } = dreamDialogue(text);
  if (!input.force && userTurns.length < DREAM_MIN_MESSAGES) return 'skipped';

  const date = new Date().toISOString().slice(0, 10);
  const run = input.store.claimDreamRun({
    userId: runKey,
    tenantId,
    dreamDate: date,
    force: input.force === true
  });
  if (!run) return 'skipped';

  try {
    // Support unlabelled manual input while keeping assistant replies as context only.
    const userText = userTurns.length > 0 ? userTurns.join('\n') : assistantText ? '' : text;
    const facts = await extractDialogueFacts({ userText, assistantText, completeText: input.completeText });
    const written: string[] = [];
    for (const fact of facts) {
      if (isSystemTemplateContent(fact.content)) continue;
      const saved = saveSemanticFact(input.store, {
        userId,
        tenantId,
        category: fact.category,
        content: fact.content,
        importance: fact.importance,
        source: 'dream',
        agentId: botAgentId
      });
      if (saved) written.push(`- (${fact.category}) ${fact.content}`);
    }

    const journal = `# 梦境日记 ${date}\n\n${written.join('\n') || '（无可蒸馏事实）'}\n`;
    if (input.stateDir) {
      try {
        const userDir = join(input.stateDir, 'memory-journals', userId);
        const tenantDir = tenantId
          ? join(userDir, `tenant-${encodeURIComponent(tenantId)}`)
          : userDir;
        const dir = botAgentId
          ? join(tenantDir, 'bots', encodeURIComponent(botAgentId))
          : tenantDir;
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${date}.md`), journal, 'utf8');
      } catch {
        /* fail-soft */
      }
    }
    input.store.finishDreamRun(run.id, {
      status: 'completed',
      factsCount: written.length,
      summary: `distilled ${written.length} facts`,
      journal
    });
    lastAutoDreamAt.set(runKey, Date.now());
    return 'processed';
  } catch (e) {
    log.warn(`dreamNow failed: ${e instanceof Error ? e.message : String(e)}`);
    try {
      input.store.finishDreamRun(run.id, { status: 'error', factsCount: 0, summary: String(e) });
    } catch {
      /* noop */
    }
    return 'error';
  }
}

export function latestDreamRun(
  store: AgentMemoryStore,
  userId: string,
  opts?: { tenantId?: string; agentId?: string }
): MemoryDreamRun | null {
  return store.latestDreamRun(dreamRunKey(userId, opts));
}
