/**
 * Match semantic facts by slot and reconcile changes at clause boundaries.
 */

import { isLowValueSemanticContent, sanitizeSemanticFactContent } from './memory-gate.js';

export const SEMANTIC_MERGE_SCORE_MIN = 0.78;

const IDENTITY_HINT_RE = /姓名|名字|称呼|叫我|叫你|职业|就职|公司|偏好|助手|工程师|用户是|我是/;
const CORRECTION_PREFIX = /^(?:更正|纠正|修正|correction)\s*[:：]\s*/i;
const LABEL = /^([\p{L}\s/]{1,24})\s*[:：](?!\/\/)\s*(.+)$/u;
const SLOT_BY_LABEL = new Map([
  ['语言', 'reply-language'], ['回复语言', 'reply-language'], ['用户语言', 'reply-language'],
  ['身份', 'occupation'], ['职业', 'occupation'], ['职业/身份', 'occupation'],
  ['用户身份', 'occupation'], ['用户职业', 'occupation'], ['用户职业/身份', 'occupation'],
  ['包管理器', 'dependency-manager'], ['依赖管理', 'dependency-manager'],
  ['姓名', 'name'], ['名字', 'name'], ['用户姓名', 'name'], ['用户名字', 'name']
]);
const SLOT_PATTERNS = [
  ['dependency-manager', /^(?:(?:使用|用|采用)\s*)?([\w.-]+)\s*(?:来)?管理(?:项目)?依赖$/i],
  ['dependency-manager', /^(?:用\s*)?(npm|pnpm|yarn|bun)$/i],
  ['reply-language', /^(?:(?:所有)?回复\s*(?:使用|用)\s*|(?:使用|用|说)\s*)?(简体中文|繁体中文|[中英日德法韩俄西葡][文语]|汉语|普通话|粤语|English|Chinese|Japanese|Korean|French|German|Spanish|Portuguese|Russian)(?:\s*回复)?$/i],
  ['occupation', /^([\p{L}\d +.#-]{1,32}工程师)$/u],
  ['name', /^(?:姓名|名字)(?:是|为|叫)\s*(.+)$/]
] as const;

export interface SemanticMergeHit {
  id: string;
  content: string;
  score: number;
  category?: string;
}

export type SemanticCategory = 'fact' | 'preference' | 'entity' | 'concept';

export type SemanticMergeAction = 'duplicate' | 'refines' | 'supersedes' | 'conflict';

export interface SemanticMergeDecision {
  action: SemanticMergeAction;
  mergedContent: string;
  replacedClause?: string;
  reason: string;
}

interface FactClause {
  text: string;
  body: string;
  label?: string;
  slot?: string;
  value: string;
  correction: boolean;
  shift: boolean;
  previousValue?: string;
  negated?: boolean;
}

export function mergeSemanticFactContent(existing: string, incoming: string): string {
  return classifySemanticMerge(existing, incoming).mergedContent;
}

export function hasExplicitSemanticCorrection(content: string): boolean {
  return splitFactParts(content).some((part) => {
    const body = part.replace(CORRECTION_PREFIX, '');
    return body.length > 0 && body !== part;
  });
}

export function classifySemanticMerge(
  existing: string,
  incoming: string,
  options?: { requireExplicitSupersession: boolean }
): SemanticMergeDecision {
  const a = sanitizeSemanticFactContent(existing);
  const b = sanitizeSemanticFactContent(incoming);
  if (!b || a === b) return { action: 'duplicate', mergedContent: a, reason: 'already_recorded' };
  if (!a) return { action: 'refines', mergedContent: b, reason: 'empty_existing_fact' };

  let clauses = splitFactParts(a).map(parseClause);
  let replacedClause: string | undefined;
  for (const [index, next] of splitFactParts(b).map(parseClause).entries()) {
    const matches = replacementIndexes(clauses, next, index === 0 && clauses.length === 1);
    if (matches.length === 0) {
      if (next.correction) return { action: 'conflict', mergedContent: a, reason: 'correction_target_unclear' };
      if (!clauses.some((clause) => equivalentSlotValue(clause, next))) clauses.push(next);
      continue;
    }
    if (options?.requireExplicitSupersession && !next.correction && !next.shift) {
      return { action: 'conflict', mergedContent: a, reason: 'pinned_fact_requires_explicit_update' };
    }
    const first = matches[0]!;
    replacedClause ??= clauses[first]!.text;
    clauses = clauses.flatMap((clause, i) => {
      if (i === first) return [next];
      return matches.includes(i) || equivalentSlotValue(clause, next) ? [] : [clause];
    });
  }

  if (replacedClause !== undefined) {
    return { action: 'supersedes', mergedContent: clauses.map((clause) => clause.text).join('；'), replacedClause, reason: 'new_value_for_slot' };
  }
  const mergedContent = b.includes(a) ? b : mergeFactParts(clauses.map((clause) => clause.text));
  if (mergedContent === a || a.includes(b)) return { action: 'duplicate', mergedContent: a, reason: 'already_recorded' };
  return { action: 'refines', mergedContent, reason: 'adds_detail' };
}

function mergeFactParts(parts: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    if (isLowValueSemanticContent(p)) continue;
    const key = normalizeFactKey(p);
    if (!key || seen.has(key)) continue;
    const dominated = out.findIndex((x) => x.includes(p) || p.includes(x) || normalizeFactKey(x) === key);
    if (dominated >= 0) {
      if (p.length > out[dominated]!.length) out[dominated] = p;
      continue;
    }
    seen.add(key);
    out.push(p);
  }
  const merged = out.join('；');
  return merged.length > 600 ? merged.slice(0, 600) : merged;
}

function readShift(body: string): Pick<FactClause, 'shift' | 'previousValue' | 'negated' | 'body'> {
  const preference = body.match(/^(?:i\s+)?prefer\s+(.+?)\s+over\s+(.+)$/i);
  if (preference) return { shift: true, body: preference[1]!, previousValue: comparisonKey(preference[2]!) };
  const replacement = body.match(/^(?:不再用\s*(.+?)\s*[，,]\s*)?(.*?)(?:改用|换成|从?现在(?:起|开始)?(?:使)?用|\bswitched\s+to\b|\bnow\s+use\b)\s*(.+)$/i);
  if (replacement) {
    return {
      shift: true,
      body: replacement[2] ? `${replacement[2]}用${replacement[3]}` : replacement[3]!,
      previousValue: replacement[1] ? comparisonKey(replacement[1]) : undefined
    };
  }
  const negation = body.match(/^(.*?)不再用\s*(.+)$/);
  if (negation) return { shift: true, body: negation[1] ? `${negation[1]}用${negation[2]}` : negation[2]!, negated: true };
  return { shift: false, body };
}

function parseClause(text: string): FactClause {
  const statement = text.replace(CORRECTION_PREFIX, '');
  const labeled = statement.match(LABEL);
  const label = labeled && comparisonKey(labeled[1]!);
  const valueText = (labeled?.[2] ?? statement).replace(/^(?:(?:用户|我)(?:偏好(?:是|为)?|是|为)?\s*|(?:i|user)\s+)/i, '');
  const shift = readShift(valueText);
  const body = shift.body;
  const field = label === '偏好' ? '用户偏好' : label || undefined;
  const labeledSlot = field && field !== '用户偏好' ? SLOT_BY_LABEL.get(field) ?? field : undefined;
  const clause = { ...shift, text, body, label: field, correction: statement !== text && Boolean(statement) };
  for (const [slot, pattern] of SLOT_PATTERNS) {
    if (labeledSlot && labeledSlot !== slot) continue;
    const value = body.match(pattern)?.[1];
    if (value) return { ...clause, slot, value: comparisonKey(value) };
  }
  return {
    ...clause, slot: labeledSlot, value: comparisonKey(body)
  };
}

function comparisonKey(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase();
}

function slotMatch(a: FactClause, b: FactClause): number {
  if (a.slot && b.slot) return a.slot === b.slot ? 3 : 0;
  if (b.previousValue && a.value === b.previousValue) return 3;
  const similarity = lexicalOverlapScore(a.body, b.body);
  if (a.label && a.label === b.label) return 2 + similarity / 2;
  if ((b.correction || b.shift) && similarity >= 0.5) return similarity;
  return 0;
}

function equivalentSlotValue(a: FactClause, b: FactClause): boolean {
  return Boolean(a.slot) && a.slot === b.slot && a.value === b.value && Boolean(a.negated) === Boolean(b.negated);
}

function contradicts(a: FactClause, b: FactClause): boolean {
  if (b.negated) return !a.negated && a.value === b.value;
  if (a.value === b.value) return Boolean(a.negated);
  return b.shift || !(a.body.includes(b.body) || b.body.includes(a.body));
}

function replacementIndexes(clauses: FactClause[], next: FactClause, singleClause: boolean): number[] {
  if (next.correction && singleClause) return [0];
  const scores = clauses.map((clause) => slotMatch(clause, next));
  const best = Math.max(0, ...scores);
  if (best === 0) return [];
  const matches = scores.flatMap((score, i) => score === best ? [i] : []);
  // A broad label or overlapping terms may identify a topic but cannot resolve a tie.
  if (best < 3 && matches.length > 1) return [];
  return matches.filter((i) => next.correction || contradicts(clauses[i]!, next));
}

function splitFactParts(text: string): string[] {
  return text
    .split(/[；;。\n]+/)
    .map((s) => s.trim())
    .filter((s) => s && !isLowValueSemanticContent(s));
}

function normalizeFactKey(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase().slice(0, 48);
}

function identityTokens(s: string): string[] {
  const out: string[] = [];
  for (const m of s.match(/[A-Za-z0-9_]{2,}/g) || []) out.push(m.toLowerCase());
  for (const run of s.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
    out.push(run);
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

/** Identity overlap: both sides have identity hints and share ≥2 tokens. */
export function identityTextOverlap(a: string, b: string): boolean {
  if (!IDENTITY_HINT_RE.test(a) || !IDENTITY_HINT_RE.test(b)) return false;
  const sa = new Set(identityTokens(a));
  let overlap = 0;
  for (const t of identityTokens(b)) {
    if (sa.has(t)) overlap++;
  }
  return overlap >= 2;
}

export function lexicalOverlapScore(a: string, b: string): number {
  const ta = new Set(identityTokens(a));
  const tb = identityTokens(b);
  if (ta.size === 0 || tb.length === 0) return 0;
  let inter = 0;
  const seen = new Set<string>();
  for (const t of tb) {
    if (ta.has(t) && !seen.has(t)) {
      inter++;
      seen.add(t);
    }
  }
  const union = ta.size + new Set(tb).size - inter;
  return union === 0 ? 0 : inter / union;
}

export function findSimilarSemanticFact(params: {
  content: string;
  category: string;
  candidates: Array<{ id: string; content: string; category?: string }>;
}): SemanticMergeHit | null {
  const identityCats = new Set(['fact', 'preference']);
  const ranked: Array<{ hit: SemanticMergeHit; slotScore: number; lexicalScore: number }> = [];
  const incoming = splitFactParts(sanitizeSemanticFactContent(params.content)).map(parseClause);
  const correction = incoming.some((part) => part.correction);
  for (const c of params.candidates) {
    const cat = c.category || params.category;
    if (cat !== params.category) {
      if (!(identityCats.has(cat) && identityCats.has(params.category))) continue;
    }
    const clauses = splitFactParts(sanitizeSemanticFactContent(c.content)).map(parseClause);
    const slotScore = Math.max(0, ...incoming.flatMap((part) => clauses.map((clause) => slotMatch(clause, part))));
    const lexicalScore = lexicalOverlapScore(c.content, params.content);
    const score = slotScore > 0 ? 1 : lexicalScore;
    const identityOverlap = !correction && identityTextOverlap(c.content, params.content);
    if (score >= SEMANTIC_MERGE_SCORE_MIN || identityOverlap) {
      ranked.push({
        hit: { id: c.id, content: c.content, score: Math.max(score, identityOverlap ? 0.8 : 0), category: cat },
        slotScore, lexicalScore
      });
    }
  }
  ranked.sort((a, b) => b.slotScore - a.slotScore || b.hit.score - a.hit.score || b.lexicalScore - a.lexicalScore);
  return ranked[0]?.hit ?? null;
}
