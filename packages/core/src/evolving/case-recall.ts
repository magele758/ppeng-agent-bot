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

const CLAUSE_SPLIT = /[,;!?，；、。！？|\n]|\.(?=\s|$)|\s+(?:or|but|however|whereas)\s+|但是|而是|不过/i;
const SUBORDINATE_WHILE_SPLIT = /\bwhile\s+[^,;.!?]+?\s+(?=(?:we|i|you|they|it)\s+(?:will|shall|should|must|can|are|need|have|run|execute|perform|do)\b)/i;
const ADVISORY_LINE = /not applicable when\s*:|shadow coach|\[evolving\]/i;
const LEADING_NEGATION = /\b(?:no|not|don t|do not|does not|did not|cannot|can not|cant|won t|will not|should not|must not|never|avoid|non|without|untouched)\b|不要|不做|不执行|不进行|不运行|不跑|不触碰|不操作|切勿|禁止|避免|跳过|无需|无须|(?<!特)别(?!人)|(?:^|[\s请就千万本])勿|(?:^|[\s请就千万本])非(?!常)/u;
const TRAILING_UNTOUCHED = /^ (?:(?:should|must|will|be|stay|stays|remain|remains|left|keep|kept) )*untouched\b/;
const ASCII_WORD_CHAR = /[a-z0-9]/;
const ROLE_LINE = /^(system|user|assistant|tool)\s*:\s*(.*)$/i;

function cjkCount(text: string): number {
  return text.match(/\p{Script=Han}/gu)?.length ?? 0;
}

function splitClauses(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(CLAUSE_SPLIT)) {
    const subMatch = SUBORDINATE_WHILE_SPLIT.exec(part);
    if (subMatch) {
      const splitAt = subMatch.index + subMatch[0].length;
      const head = normalizeClause(part.slice(0, splitAt));
      const tail = normalizeClause(part.slice(splitAt));
      if (head) out.push(head);
      if (tail) out.push(tail);
      continue;
    }
    const normalized = normalizeClause(part);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Keep the latest user message in a role-prefixed query, or plain task text.
 * Continuation lines belong to the message whose header preceded them.
 */
export function focusEvolvingQuery(queryText: string): string {
  let lastUser: string[] = [];
  const plain: string[] = [];
  let role: string | undefined;
  for (const raw of queryText.split('\n')) {
    const header = ROLE_LINE.exec(raw.trimEnd());
    if (header) {
      role = header[1]!.toLowerCase();
      if (role === 'user') lastUser = [];
    }
    const line = (header?.[2] ?? raw).trim();
    if (!line || ADVISORY_LINE.test(line)) continue;
    if (role === 'user') lastUser.push(line);
    else if (!role) plain.push(line);
  }
  return (role ? lastUser : plain).join('\n');
}

function matchesWordBoundaries(clause: string, query: string, start: number, end: number): boolean {
  if (ASCII_WORD_CHAR.test(clause[0]!) && ASCII_WORD_CHAR.test(query[start - 1] ?? '')) return false;
  return !ASCII_WORD_CHAR.test(clause.at(-1)!) || !ASCII_WORD_CHAR.test(query[end] ?? '');
}

function contiguousClauseMatches(clause: string, query: string): boolean {
  if (cjkCount(clause) < 3 && (!clause.includes(' ') || clause.length < 4)) return false;
  for (let start = query.indexOf(clause); start !== -1; start = query.indexOf(clause, start + 1)) {
    const end = start + clause.length;
    if (!matchesWordBoundaries(clause, query, start, end)) continue;
    const prefix = query.slice(0, start);
    if (LEADING_NEGATION.test(prefix) || /[别勿非]$/u.test(prefix.trimEnd())) continue;
    if (TRAILING_UNTOUCHED.test(query.slice(end))) continue;
    return true;
  }
  return false;
}

function tokensInSameClause(clause: string, queryClause: string, minTokens: number): boolean {
  const tokens = substantiveTokens(clause);
  if (tokens.length < minTokens || LEADING_NEGATION.test(clause) !== LEADING_NEGATION.test(queryClause)) return false;
  const queryTokens = new Set(substantiveTokens(queryClause));
  return tokens.every((token) => queryTokens.has(token));
}

function clausesMatch(conditions: string[], queries: string[], minTokens: number): boolean {
  for (const condition of conditions) {
    if (substantiveTokens(condition).length === 0 && cjkCount(condition) < 3) continue;
    for (const query of queries) {
      if (contiguousClauseMatches(condition, query) || tokensInSameClause(condition, query, minTokens)) return true;
    }
  }
  return false;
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
  return clausesMatch(splitClauses(notApplicableWhen), splitClauses(focusEvolvingQuery(queryText)), 2);
}

/**
 * A specific applicability clause must match a phrase or its substantive tokens
 * in the same context clause. A single substantive token can be a trigger.
 */
export function positiveApplicabilityMatches(
  applicableWhen: string | null | undefined,
  contextText: string | null | undefined
): boolean {
  if (!applicableWhen?.trim() || !contextText?.trim()) return false;
  return clausesMatch(splitClauses(applicableWhen), splitClauses(focusEvolvingQuery(contextText)), 1);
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
    if (matchesNegativeCondition(r.notApplicableWhen, ctx.queryText) ||
        matchesNegativeCondition(r.notApplicableWhen, abortContext)) continue;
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
