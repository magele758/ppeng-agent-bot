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
  /** Prefix-stripped clause, before shift normalization. */
  statement: string;
  body: string;
  label?: string;
  slot?: string;
  value: string;
  correction: boolean;
  shift: boolean;
  previousValue?: string;
  negated?: boolean;
}

const UMBRELLA_LABELS = new Set(['用户偏好', '偏好', 'preference', 'userpreference']);
const BROAD_TOPIC_PREFIX = /^(?:用户偏好|偏好|习惯|规则|preference|rule|note)\s*[:：]?\s*/i;
const GENERIC_TOPIC = new Set([
  '用户', '偏好', '习惯', '规则', '使用', '采用', '管理', '进行', '处理', '执行', '支持', '需要', '通过', '方式', '系统', '设置', '功能',
  'user', 'prefer', 'preference', 'note', 'rule', 'use', 'using', 'manage', 'run', 'with', 'for', 'the', 'and', '所有', '回复'
]);
const SCHEDULE_SOURCE = '每?星期[一二三四五六日天]|每?周[一二三四五六日天]|monday|tuesday|wednesday|thursday|friday|saturday|sunday|清晨|凌晨|上午|下午|晚上|中午|早上|傍晚|morning|afternoon|evening|night|\\d{1,2}:\\d{2}|每天|每周|每月|每日|每小时|daily|weekly|monthly|hourly';
const SCHEDULE_ACTION_FAMILIES: Array<[string, RegExp]> = [
  ['release', /发布|上线|部署|发版|推送|\b(?:release|deploy|ship|publish|rollout)\b/i],
  ['archive', /归档|封存|\b(?:archive|freeze)\b/i],
  ['backup', /备份|快照|\b(?:backup|snapshot)\b/i],
  ['test', /测试|压测|演练|验证|核验|\b(?:test|verify|qa|benchmark)\b/i],
  ['clean', /清理|清除|删除|回收|\b(?:clean|cleanup|prune|purge|delete)\b/i],
  ['review', /评审|审查|巡检|复核|盘点|\b(?:review|audit|inspect)\b/i]
];
const PREDICATE_SLOT_SOURCE = '周[一二三四五六日天]|星期[一二三四五六日天]|monday|tuesday|wednesday|thursday|friday|saturday|sunday|上午|下午|中午|晚上|凌晨|早上|傍晚|清晨|morning|afternoon|evening|pnpm|yarn|npm|bun|简体中文|繁体中文|中文|英文|英语|日文|日语|english|chinese';

function predicateSlotPattern(): RegExp {
  return new RegExp(PREDICATE_SLOT_SOURCE, 'gi');
}

/** Drop 更正/纠正/修正/correction markers. The marker stays on the decision, not in the stored sentence. */
export function stripSemanticCorrectionPrefix(content: string): string {
  return content.replace(/(^|[；;。\n])(\s*)(?:更正|纠正|修正|correction)\s*[:：]\s*/gi, '$1$2').trim();
}

export function mergeSemanticFactContent(existing: string, incoming: string): string {
  const decision = classifySemanticMerge(existing, incoming);
  const strippedIncoming = stripSemanticCorrectionPrefix(incoming).trim();
  // A one-clause correction used to come back as the caller's original sentence.
  // Stored rows use the stripped decision text; this helper keeps that one surface.
  if (hasExplicitSemanticCorrection(incoming) && decision.mergedContent === strippedIncoming) return incoming.trim();
  return decision.mergedContent;
}

export function hasExplicitSemanticCorrection(content: string): boolean {
  return splitFactParts(content).some((part) => {
    const body = part.replace(CORRECTION_PREFIX, '');
    return body.length > 0 && body !== part;
  });
}

interface ClauseReconcileOutcome {
  clauses: FactClause[];
  conflictReason?: string;
  replacedClause?: string;
  framed?: boolean;
  scheduled?: boolean;
}

function reconcileIncomingClause(clauses: FactClause[], next: FactClause): ClauseReconcileOutcome {
  const matches = replacementIndexes(clauses, next);
  const framedAt = matches.length === 0 ? frameIndex(clauses, next) : -1;
  const scheduleAt = matches.length === 0 && framedAt < 0 ? scheduleConflictIndex(clauses, next) : -1;
  if (matches.length === 0 && framedAt < 0 && scheduleAt < 0) {
    if (clauses.some((clause) => compatibleDistinctSchedule(clause.statement, next.statement))) {
      return { clauses, conflictReason: 'distinct_scheduled_action' };
    }
    const distinctSlot = Boolean(next.slot) && !clauses.some((clause) => clause.slot === next.slot);
    if (!distinctSlot && clauses.some((clause) => ambiguousOverlap(clause.statement, next.statement))) {
      return { clauses, conflictReason: 'ambiguous_overlap' };
    }
    if (next.correction && !next.slot && !clauses.some((clause) => specificTopicOverlap(clause.statement, next.statement))) {
      return { clauses, conflictReason: 'correction_target_unclear' };
    }
    const appended = clauses.some((clause) => equivalentSlotValue(clause, next)) ? clauses : [...clauses, next];
    return { clauses: appended };
  }
  const first = matches.length > 0 ? matches[0]! : framedAt >= 0 ? framedAt : scheduleAt;
  const updated = clauses.flatMap((clause, i) => {
    if (i === first) return [next];
    return matches.includes(i) || equivalentSlotValue(clause, next) ? [] : [clause];
  });
  return {
    clauses: updated,
    replacedClause: clauses[first]!.text,
    framed: framedAt >= 0,
    scheduled: scheduleAt >= 0
  };
}

function supersedeReason(corrected: boolean, framed: boolean, scheduled: boolean): string {
  if (corrected) return 'explicit_correction';
  if (framed) return 'common_frame_slot_diff';
  if (scheduled) return 'conflicting_schedule';
  return 'new_value_for_slot';
}

function finalizeUnreplacedMerge(a: string, b: string, clauses: FactClause[]): SemanticMergeDecision {
  const mergedContent = mergeFactParts(clauses.map(displayClause));
  const incomingDisplay = stripSemanticCorrectionPrefix(b);
  if (mergedContent === a || a.includes(incomingDisplay)) {
    return { action: 'duplicate', mergedContent: a, reason: 'already_recorded' };
  }
  if (incomingDisplay.includes(a) || b.includes(a)) {
    return { action: 'refines', mergedContent: incomingDisplay.includes(a) ? incomingDisplay : mergedContent, reason: 'adds_detail' };
  }
  const existingParts = splitFactParts(a);
  if (existingParts.some((part) => contradictorySchedule(part, incomingDisplay))) {
    const kept = existingParts.filter((part) => !contradictorySchedule(part, incomingDisplay));
    return { action: 'supersedes', mergedContent: mergeFactParts([...kept, incomingDisplay]), reason: 'conflicting_schedule' };
  }
  return { action: 'refines', mergedContent, reason: 'appended_clause' };
}

export function classifySemanticMerge(
  existing: string,
  incoming: string,
  options?: { requireExplicitSupersession: boolean }
): SemanticMergeDecision {
  const a = sanitizeSemanticFactContent(existing);
  const b = sanitizeSemanticFactContent(incoming);
  if (!b || a === b) return { action: 'duplicate', mergedContent: a, reason: 'already_recorded' };
  if (!a) return { action: 'refines', mergedContent: stripSemanticCorrectionPrefix(b), reason: 'empty_existing_fact' };
  // A weak source may confirm an identical fact, but it may not change a pinned one.
  // Correction or shift wording inside that source is not authorization.
  if (options?.requireExplicitSupersession) {
    return { action: 'conflict', mergedContent: a, reason: 'pinned_fact_requires_explicit_update' };
  }

  let clauses = splitFactParts(a).map(parseClause);
  const incomingClauses = splitFactParts(b).map(parseClause);
  const corrected = incomingClauses.some((clause) => clause.correction);
  let replacedClause: string | undefined;
  let framed = false;
  let scheduled = false;
  for (const next of incomingClauses) {
    const step = reconcileIncomingClause(clauses, next);
    if (step.conflictReason) return { action: 'conflict', mergedContent: a, reason: step.conflictReason };
    clauses = step.clauses;
    if (step.framed) framed = true;
    if (step.scheduled) scheduled = true;
    if (step.replacedClause !== undefined) replacedClause ??= step.replacedClause;
  }

  if (replacedClause !== undefined) {
    return {
      action: 'supersedes',
      mergedContent: clauses.map(displayClause).filter(Boolean).join('；'),
      replacedClause,
      reason: supersedeReason(corrected, framed, scheduled)
    };
  }
  return finalizeUnreplacedMerge(a, b, clauses);
}

function displayClause(clause: FactClause): string {
  return stripSemanticCorrectionPrefix(clause.text) || clause.statement || clause.text;
}

function cjkCount(text: string): number {
  return text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
}

function wordCount(text: string): number {
  return text.match(/[A-Za-z0-9]+/g)?.length ?? 0;
}

function sharedFrame(a: string, b: string): boolean {
  if (!a || !b || a === b || a.includes(b) || b.includes(a)) return false;
  let prefix = 0;
  const limit = Math.min(a.length, b.length);
  while (prefix < limit && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  if (!a.slice(prefix, a.length - suffix) || !b.slice(prefix, b.length - suffix)) return false;
  const prefixText = a.slice(0, prefix);
  const suffixText = suffix > 0 ? a.slice(a.length - suffix) : '';
  const prefixOk = cjkCount(prefixText) >= 4 || wordCount(prefixText) >= 2;
  const suffixOk = cjkCount(suffixText) >= 3 || wordCount(suffixText) >= 1;
  return prefixOk && suffixOk;
}

function skeleton(text: string): string {
  return text.replace(predicateSlotPattern(), '').replace(/[\s:：,，]/g, '');
}

function samePredicateDifferentSlot(a: string, b: string): boolean {
  const slots = (text: string) => (text.match(predicateSlotPattern()) ?? []).map((token) => token.toLowerCase());
  const left = slots(a);
  const right = slots(b);
  if (left.length === 0 || right.length === 0 || left.join('\0') === right.join('\0')) return false;
  const leftSkeleton = skeleton(a);
  return leftSkeleton.length >= 4 && leftSkeleton === skeleton(b);
}

function tokenSetEqual(a: string, b: string): boolean {
  const left = identityTokens(a);
  const right = identityTokens(b);
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return new Set(left).size === rightSet.size && left.every((token) => rightSet.has(token));
}

function ambiguousOverlap(a: string, b: string): boolean {
  if (!a || !b || a === b || a.includes(b) || b.includes(a)) return false;
  if (sharedFrame(a, b) || samePredicateDifferentSlot(a, b)) return false;
  if (lexicalOverlapScore(a, b) < SEMANTIC_MERGE_SCORE_MIN) return false;
  return !tokenSetEqual(a, b);
}

function frameIndex(clauses: FactClause[], next: FactClause): number {
  return clauses.findIndex((clause) => sharedFrame(clause.statement, next.statement) || samePredicateDifferentSlot(clause.statement, next.statement));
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
    const lead = replacement[2]?.trim() ?? '';
    const pronoun = /^(?:i|we|user|我|用户)?$/i.test(lead);
    return {
      shift: true,
      body: lead && !pronoun ? `${lead}用${replacement[3]}` : replacement[3]!,
      previousValue: replacement[1] ? comparisonKey(replacement[1]) : undefined
    };
  }
  const negation = body.match(/^(.*?)不再用\s*(.+)$/);
  if (negation) return { shift: true, body: negation[1] ? `${negation[1]}用${negation[2]}` : negation[2]!, negated: true };
  return { shift: false, body };
}

function parseClause(text: string): FactClause {
  const statement = text.replace(CORRECTION_PREFIX, '').trim();
  const labeled = statement.match(LABEL);
  const label = labeled && comparisonKey(labeled[1]!);
  const valueText = (labeled?.[2] ?? statement).replace(/^(?:(?:用户|我)(?:偏好(?:是|为)?|是|为)?\s*|(?:i|user)\s+)/i, '');
  const shift = readShift(valueText);
  const body = shift.body;
  const field = label === '偏好' ? '用户偏好' : label || undefined;
  const labeledSlot = field && field !== '用户偏好' ? SLOT_BY_LABEL.get(field) ?? field : undefined;
  const clause = { ...shift, text, statement, body, label: field, correction: statement !== text && Boolean(statement) };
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

function isUmbrellaLabel(label: string | undefined): boolean {
  return Boolean(label) && UMBRELLA_LABELS.has(label!.replace(/\s+/g, '').toLowerCase());
}

function stripBroadTopicPrefix(text: string): string {
  let rest = text.trim();
  let next = rest.replace(BROAD_TOPIC_PREFIX, '').trim();
  while (next && next !== rest) {
    rest = next;
    next = rest.replace(BROAD_TOPIC_PREFIX, '').trim();
  }
  return rest;
}

function topicTokens(text: string): string[] {
  return identityTokens(stripBroadTopicPrefix(text)).filter((token) => !GENERIC_TOPIC.has(token));
}

function domainOverlapCount(a: string, b: string): number {
  const right = new Set(topicTokens(b));
  const seen = new Set<string>();
  for (const token of topicTokens(a)) {
    if (right.has(token)) seen.add(token);
  }
  return seen.size;
}

function scheduleTokens(text: string): string[] {
  return [...new Set((stripBroadTopicPrefix(text).match(new RegExp(SCHEDULE_SOURCE, 'gi')) ?? []).map((token) => token.toLowerCase()))];
}

function scheduleActionFamilies(text: string): string[] {
  const body = stripBroadTopicPrefix(text);
  return SCHEDULE_ACTION_FAMILIES.filter(([, re]) => re.test(body)).map(([family]) => family);
}

function compatibleDistinctSchedule(a: string, b: string): boolean {
  if (scheduleTokens(a).length === 0 || scheduleTokens(b).length === 0) return false;
  const left = scheduleActionFamilies(a);
  const right = scheduleActionFamilies(b);
  if (left.length === 0 || right.length === 0) return false;
  return !left.some((family) => right.includes(family));
}

function contradictorySchedule(a: string, b: string): boolean {
  const left = scheduleTokens(a);
  const right = scheduleTokens(b);
  if (left.length === 0 || right.length === 0 || left.slice().sort().join('|') === right.slice().sort().join('|')) return false;
  if (compatibleDistinctSchedule(a, b)) return false;
  const leftActions = scheduleActionFamilies(a);
  const rightActions = scheduleActionFamilies(b);
  if (leftActions.length > 0 && rightActions.length > 0 && !leftActions.some((family) => rightActions.includes(family))) {
    return false;
  }
  return domainOverlapCount(a, b) >= 1;
}

function scheduleConflictIndex(clauses: FactClause[], next: FactClause): number {
  return clauses.findIndex((clause) => contradictorySchedule(clause.statement, next.statement));
}

function specificTopicOverlap(a: string, b: string): boolean {
  const right = new Set(topicTokens(b));
  return topicTokens(a).some((token) => right.has(token));
}

function slotMatch(a: FactClause, b: FactClause): number {
  if (a.slot && b.slot) return a.slot === b.slot ? 3 : 0;
  if (b.previousValue && a.value === b.previousValue) return 3;
  const similarity = lexicalOverlapScore(a.body, b.body);
  if (a.label && a.label === b.label) {
    if (isUmbrellaLabel(a.label) && !specificTopicOverlap(a.body, b.body)) return 0;
    return 2 + similarity / 2;
  }
  if ((b.correction || b.shift) && similarity >= 0.5 && specificTopicOverlap(a.body, b.body)) return similarity;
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

function replacementIndexes(clauses: FactClause[], next: FactClause): number[] {
  const scores = clauses.map((clause) => slotMatch(clause, next));
  const best = Math.max(0, ...scores);
  if (best === 0) return [];
  const matches = scores.flatMap((score, i) => score === best ? [i] : []);
  // A broad label or overlapping terms may identify a topic but cannot resolve a tie.
  if (best < 3 && matches.length > 1) return [];
  return matches.filter((i) => {
    if (!(next.correction || contradicts(clauses[i]!, next))) return false;
    if ((scores[i] ?? 0) >= 3) return true;
    if (next.previousValue && clauses[i]!.value === next.previousValue) return true;
    return domainOverlapCount(clauses[i]!.body, next.body) >= 2;
  });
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
