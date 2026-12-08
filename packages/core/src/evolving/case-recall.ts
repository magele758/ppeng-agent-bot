import type { AgentCaseRecord, AgentCaseStore } from '../stores/agent-case-store.js';
import { cosineSimilarity } from './embedding.js';

export interface RecallContext {
  agentId: string;
  /** Future tenant; omit/null = only global (namespace IS NULL) rows */
  namespace?: string | null;
  keywords: string[];
  queryText: string;
  limit: number;
}

function tokenizeHint(text: string): string[] {
  return text
    .split(/[\s/,:;|]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .slice(0, 12);
}

const NEGATIVE_STOPWORDS = new Set([
  'a', 'about', 'after', 'all', 'also', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'before',
  'being', 'but', 'by', 'can', 'case', 'could', 'did', 'do', 'does', 'during', 'else', 'for', 'from',
  'had', 'has', 'have', 'here', 'how', 'if', 'in', 'into', 'is', 'it', 'its', 'just', 'may', 'might',
  'must', 'need', 'needs', 'no', 'not', 'of', 'on', 'only', 'or', 'our', 'over', 'per', 'shall',
  'should', 'so', 'some', 'such', 'task', 'than', 'that', 'the', 'their', 'then', 'there', 'they',
  'this', 'to', 'under', 'use', 'used', 'user', 'using', 'very', 'via', 'was', 'we', 'were', 'what',
  'when', 'where', 'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'yes', 'you', 'your'
]);

function normalizeClause(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function substantiveTokens(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(' ').filter((token) => token.length >= 3 && !NEGATIVE_STOPWORDS.has(token));
}

function sharesSubstantiveTokens(left: string[], right: Set<string>, minimum: number): boolean {
  const seen = new Set<string>();
  for (const token of left) {
    if (seen.has(token) || !right.has(token)) continue;
    seen.add(token);
    if (seen.size >= minimum) return true;
  }
  return false;
}

const CLAUSE_SPLIT = /[,;，；、|\n]|\s+or\s+/i;
const ADVISORY_LINE = /not applicable when\s*:|shadow coach/i;
const NEGATION_WORD = /\b(?:not|untouched|staging)\b/;
const NEGATION_CJK = /不要|跳过|非/;
const ROLE_LINE = /^(system|user|assistant|tool)\s*:\s*(.*)$/i;

function cjkCount(text: string): number {
  return text.match(/\p{Script=Han}/gu)?.length ?? 0;
}

function hasNegationMarker(normalizedClause: string): boolean {
  return NEGATION_WORD.test(normalizedClause) || NEGATION_CJK.test(normalizedClause);
}

function splitClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT)
    .map((part) => normalizeClause(part))
    .filter(Boolean);
}

/**
 * Negative exclusion sees the current user query and abort context.
 * Older user lines, assistant lines, and coach advisories do not count.
 */
export function focusEvolvingQuery(queryText: string): string {
  const lastUser: string[] = [];
  const plain: string[] = [];
  let sawRole = false;
  for (const raw of queryText.split('\n')) {
    const line = raw.trim();
    if (!line || ADVISORY_LINE.test(line)) continue;
    const role = ROLE_LINE.exec(line);
    if (!role) {
      plain.push(line);
      continue;
    }
    sawRole = true;
    if (role[1]!.toLowerCase() === 'user') lastUser[0] = role[2] ?? '';
  }
  if (!sawRole) return plain.join('\n');
  return [lastUser[0] ?? '', ...plain].filter((part) => part.trim()).join('\n');
}

function contiguousClauseMatches(clause: string, queryClause: string): boolean {
  if (!clause || !queryClause.includes(clause)) return false;
  if (cjkCount(clause) >= 3) return true;
  const words = clause.split(' ').filter(Boolean);
  if (words.length < 2 || clause.length < 4) return false;
  return substantiveTokens(clause).length >= 1;
}

function tokensInSameClause(clause: string, queryClause: string): boolean {
  const tokens = substantiveTokens(clause);
  if (tokens.length < 2 || hasNegationMarker(queryClause)) return false;
  const queryTokens = new Set(substantiveTokens(queryClause));
  return tokens.every((token) => queryTokens.has(token));
}

/**
 * True when a stored negative boundary matches the current query.
 * Empty text, stopwords, and a single ASCII token do not exclude.
 * A hit is a contiguous clause (CJK length >= 3, or an ASCII phrase of length >= 4)
 * or every substantive token of that clause inside one sentence that is not negated.
 */
export function matchesNegativeCondition(
  notApplicableWhen: string | null | undefined,
  queryText: string
): boolean {
  if (!notApplicableWhen?.trim() || !queryText?.trim()) return false;
  const focused = focusEvolvingQuery(queryText);
  if (!focused.trim()) return false;
  const conditions = splitClauses(notApplicableWhen);
  const queries = splitClauses(focused);
  if (conditions.length === 0 || queries.length === 0) return false;
  for (const condition of conditions) {
    if (substantiveTokens(condition).length === 0 && cjkCount(condition) < 3) continue;
    for (const query of queries) {
      if (contiguousClauseMatches(condition, query) || tokensInSameClause(condition, query)) return true;
    }
  }
  return false;
}

/**
 * True when a non-empty applicability clause overlaps the clean turn context.
 * An empty clause stays permissive. A specific clause must share a phrase or token.
 */
export function positiveApplicabilityMatches(
  applicableWhen: string | null | undefined,
  contextText: string | null | undefined
): boolean {
  if (!applicableWhen?.trim()) return true;
  const focused = contextText ? focusEvolvingQuery(contextText) : '';
  if (!focused.trim()) return false;
  const clause = normalizeClause(applicableWhen);
  const context = normalizeClause(focused);
  if (!clause || !context) return false;
  const han = clause.match(/\p{Script=Han}/gu)?.join('') ?? '';
  if (han.length >= 3) return context.includes(han);
  const tokens = substantiveTokens(clause);
  if (tokens.length === 0) return true;
  if (context.includes(clause)) return true;
  const contextTokens = new Set(substantiveTokens(context));
  return tokens.some((token) => contextTokens.has(token));
}

/** True when an explicit turn context shares no substantive token with a specific applicability clause. */
export function applicableContextMismatches(
  applicableWhen: string | null | undefined,
  turnContext: string | null | undefined
): boolean {
  if (!applicableWhen?.trim() || !turnContext?.trim()) return false;
  const applicableNorm = normalizeClause(applicableWhen);
  const contextNorm = normalizeClause(turnContext);
  const applicableTokens = substantiveTokens(applicableNorm);
  const contextTokens = substantiveTokens(contextNorm);
  if (applicableTokens.length < 2 || contextTokens.length === 0) return false;
  if (contextNorm.includes(applicableNorm)) return false;
  return !sharesSubstantiveTokens(applicableTokens, new Set(contextTokens), 1);
}

export function keywordsFromAbortReason(reason: string): string[] {
  return tokenizeHint(reason);
}

/** RRF constant (common default); fuses lexical FTS order with semantic cosine order. */
const RRF_K = 60;

function rankCasesBySemanticScore(queryEmbedding: number[], pool: AgentCaseRecord[]): AgentCaseRecord[] {
  const viable = pool.filter(
    (r) => r.embedding && r.embedding.length === queryEmbedding.length
  );
  return [...viable].sort(
    (a, b) =>
      cosineSimilarity(queryEmbedding, b.embedding!) * (b.confidence + 0.01) -
      cosineSimilarity(queryEmbedding, a.embedding!) * (a.confidence + 0.01)
  );
}

/**
 * Merge two ranked lists by reciprocal rank fusion (same family as hybrid retrieval in tools like probe).
 */
function fuseLexicalAndSemanticRrf(
  ftsRows: AgentCaseRecord[],
  semRanked: AgentCaseRecord[]
): AgentCaseRecord[] {
  const recordById = new Map<string, AgentCaseRecord>();
  for (const r of ftsRows) recordById.set(r.id, r);
  for (const r of semRanked) {
    if (!recordById.has(r.id)) recordById.set(r.id, r);
  }
  const scores = new Map<string, number>();
  for (let i = 0; i < ftsRows.length; i += 1) {
    const id = ftsRows[i]!.id;
    scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
  }
  for (let i = 0; i < semRanked.length; i += 1) {
    const id = semRanked[i]!.id;
    scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1));
  }
  return [...scores.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const ra = recordById.get(a[0])!;
      const rb = recordById.get(b[0])!;
      return rb.confidence - ra.confidence;
    })
    .map(([id]) => recordById.get(id)!);
}

/**
 * Hybrid recall: SQLite FTS5 keyword hits plus optional embedding similarity, fused with RRF when both signals exist.
 * Avoids dropping strong lexical-only rows or strong semantic rows that FTS missed (previously the "some FTS rows
 * have embeddings" branch kept only embedded FTS hits).
 */
export function recallAgentCases(
  store: AgentCaseStore,
  ctx: RecallContext,
  queryEmbedding: number[] | null
): AgentCaseRecord[] {
  const kw = [...new Set([...ctx.keywords, ...tokenizeHint(ctx.queryText)])];
  const abortContext = ctx.keywords
    .map((keyword) => keyword.trim())
    .filter((keyword) => keyword.length >= 2)
    .join(' ');
  const negativeQuery = [ctx.queryText, abortContext].filter((part) => part.trim()).join('\n');
  const ftsRows = store.searchKeyword({
    agentId: ctx.agentId,
    namespace: ctx.namespace,
    keywords: kw,
    limit: Math.max(ctx.limit * 4, 16)
  });

  let rows: AgentCaseRecord[];

  if (!queryEmbedding) {
    rows = ftsRows;
  } else {
    const pool = store.listWithEmbeddings({
      agentId: ctx.agentId,
      namespace: ctx.namespace,
      maxScan: 200
    });
    const semRanked = rankCasesBySemanticScore(queryEmbedding, pool);

    if (semRanked.length === 0) {
      rows = ftsRows;
    } else if (ftsRows.length === 0) {
      rows = semRanked;
    } else {
      rows = fuseLexicalAndSemanticRrf(ftsRows, semRanked);
    }
  }

  const seen = new Set<string>();
  const out: AgentCaseRecord[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    if (matchesNegativeCondition(r.notApplicableWhen, negativeQuery)) continue;
    out.push(r);
    if (out.length >= ctx.limit) break;
  }
  return out;
}

export function formatAdvisoryFromCases(cases: AgentCaseRecord[], trigger: string): string {
  if (cases.length === 0) {
    return `[evolving] (${trigger}) No matching past cases in library. Try varying tools or narrowing the goal.`;
  }
  const lines: string[] = [`[evolving] (${trigger}) Retrieved ${cases.length} similar case(s):`];
  for (let i = 0; i < cases.length; i += 1) {
    const c = cases[i]!;
    lines.push(
      `\n--- Case ${i + 1} (outcome=${c.outcome}, conf=${c.confidence.toFixed(2)}) ---`,
      c.pivotHint ? `Pivot: ${c.pivotHint}` : '',
      c.whatWorked ? `Worked: ${c.whatWorked}` : '',
      c.whatFailed ? `Failed: ${c.whatFailed}` : '',
      c.applicableWhen ? `When: ${c.applicableWhen}` : '',
      c.notApplicableWhen?.trim() ? `Not applicable when: ${c.notApplicableWhen.trim()}` : ''
    );
  }
  lines.push('\nUse the above only if it fits the current task; do not repeat known-bad patterns.');
  return lines.filter(Boolean).join('\n');
}
