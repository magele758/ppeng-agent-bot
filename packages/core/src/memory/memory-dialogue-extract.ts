/**
 * Turn-end semantic extract: durable signals, optional LLM, heuristic fallback.
 * Fail-soft — never blocks the main loop.
 */

import { isLowValueSemanticContent, isTrivialChitchat, sanitizeSemanticFactContent } from './memory-gate.js';
import type { SemanticCategory } from './memory-semantic-merge.js';

const SEMANTIC_SIGNAL_RE =
  /我叫|叫我|叫你|你叫|称呼(?:我|你)|(?:我|你)的(?:名字|姓名)|我是|职业|就职|公司|偏好|记住|以后|从现在|改成|换成|习惯|风格|说中文|说英文|markdown/i;
const OPERATIONAL_SELF_DESCRIPTION_RE =
  /我是[^，。！？\n]{0,16}(?:部署|运行|调用|测试)(?:的)?(?=$|[，。！？\n])/g;
const DECISION_RE =
  /(?:^|(?:[，,。！？!?；;\n]|\.(?=\s|$))\s*|请记住\s*)(?:我们(?:已经|已)?决定|最终决定(?:为|是)?|方案定为|(?:(?:我们|长期)?约定)(?:为|是|如下)?|(?:(?:we|i)\s+)?(?:finally\s+)?decided\s+to\s+)\s*[,，:：]?\s*([^，,。！？!?；;\n]+?)(?=$|[，,。！!；;\n]|\.(?:\s|$))/i;
const CONVENTION_RE =
  /(?:^|(?:[，,。！？!?；;\n]|\.(?=\s|$))\s*|请记住\s*)(?:以后(?=统一(?:用|使用|采用))|(?:going forward|from now on)\b)\s*[,，:：]?\s*([^，,。！？!?；;\n]+?)(?=$|[，,。！!；;\n]|\.(?:\s|$))/i;
const UNSETTLED_DECISION_RE =
  /^(?:不了|不下|不定|不好|不下来|一下|了吗|什么|是否|考虑|待定|未定|没定|不确定|还没|尚未|暂定|再说|再看|what\b|whether\b|not\s+yet\b|unsure\b)/i;
const UNSETTLED_CLAUSE_RE =
  /[?？]|(?:还没|尚未|暂未|无法|难以|不能)决定|仍未确定|尚未确定|未确定|没确定|不确定|拿不定|没想好|再议|待定|哪一?(?:套|种|个|边|项)/i;
const VIS_PREP =
  '(?:^|[，,；;\\s]|(?:但|但是|不过|具体|最终|还|仍|都|均|仍需|仍要|需要|还要|还得|将|应|要|需))视(?![频图觉线角野窗听力为作察同化界标距轴效网点源仪镜])';
const EPHEMERAL_DECISION_RE = new RegExp(
  `(?:今天|今日|今晚|明天|刚才|刚刚|暂时|临时)(?:先|只|仅)?(?:跑|试|测|看|做|验证|执行|试跑|检查)|(?:先|再|只|仅)?(?:跑|试|测|试跑|验证|检查|执行)一[次遍下回轮]|(?:先|只|仅)?(?:执行|进行)?试跑|先试(?:一?试|一?下)|看看结果|再说|再看|再决定|取决于[^，,；;。！？!?\\n]{1,24}|${VIS_PREP}[^，,；;。！？!?\\n]{1,20}(?:而定|决定)|(?:等|待)(?:验证|测试|运行|试跑|检查)?结果(?:出来)?(?:后)?再|(?:后续|下一步|之后)(?:安排|计划|步骤|走向)?(?:取决于|视(?![频图觉线角野窗听力为作察同化界标距轴效网点源仪镜])|看|待)[^，,。！？!?；;\\n]{0,16}(?:结果|情况)|for\\s+now\\b|just\\s+(?:today|once)\\b|try\\s+it\\s+once\\b|depends?\\s+on\\s+(?:the\\s+)?(?:test|verification|run|check)?\\s*results?\\b|pending\\s+(?:test|verification|run)\\s+results?\\b`,
  'i'
);
const STRICT_EPHEMERAL_TIME_OR_TRIAL_RE =
  /(?:今天|今日|今晚|明天|刚才|刚刚|暂时|临时)(?:先|只|仅)?(?:跑|试|测|看|做|验证|执行|试跑|检查)|(?:只|仅)(?:跑|试|测|试跑|验证|检查|执行)一[次遍下回轮]|(?:先|再|只|仅)?(?:试|试跑)一[次遍下回轮]|(?:先|只|仅)?(?:执行|进行)?试跑|先试(?:一?试|一?下)|for\s+now\b|just\s+(?:today|once)\b|try\s+it\s+once\b/i;
const LEADING_PROTASIS_RE =
  /^(?:(?:但|但是|不过|并且|且)\s*)?(?:如果|假如|假设|若是|若|只要|除非|一旦|if\b|unless\b|provided\s+that\b|as\s+long\s+as\b|assuming\b)/i;
const CONJOINED_CLAUSE_RE =
  /^(?:并且|而且|且|同时|以及|并|另外|或者|或|and\b|or\b)/i;
const VIS_COND_EXPR =
  `${VIS_PREP}(?:[^，,；;。！？!?\\n]{1,20}(?:而定|决定)|[^，,；;。！？!?\\n]{0,4}(?:情况|结果|反馈|表现|效果)(?=$|[，,；;。！？!?\\n]|(?:再|来|确定|调整|安排|处理)))`;
const DEFER_LOOK_EXPR =
  '(?:(?:还需要|还需|还要|还得|还是得|仍需|仍要|只能|(?<!值|记|懒|舍|免|觉)得|(?<!优|首|率|预|事)先|(?<!主|次|重|必|首|非|需|想|正|将|前|时)要)看(?:一?[下眼遍次])?[^，,；;。！？!?\\n]{0,20}(?:能否|是否|会不会|能不能|行不行|好不好)|(?:还需要|还需|还要|还得|还是得|仍需|仍要|只能)看(?!(?:一遍|一次|清楚|仔细|明白))(?:一?[下眼])?[^，,；;。！？!?\\n]{0,20}(?:结果|情况|效果|反馈|表现|数据|意见|结论|审批|评估|评审|验收|排期|进度|条件|成本|预算|客户|业务|团队|对方|领导|老板|压测|灰度|实测|测试|验证|试跑|怎么|如何|而定|再定|再决定|再说))';
const DEFER_RECONFIRM_EXPR =
  '再确认(?=$|[，,。！？!?；;\\s]|(?:一下)?(?:是否|要不要|方案|决定|架构|模板|用不用))';
const CONTINGENT_TAIL_RE = new RegExp(
  `(?:看看结果|再说|再看|再定|再决定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|待定|看情况|看效果再|前提(?:是|为)|除非|取决于[^，,；;。！？!?\\n]{1,24}|${VIS_COND_EXPR}|(?<!查|观|阅)看(?:验证|测试|运行|试跑)?(?:结果|情况|效果)(?:再|而定|决定)|${DEFER_LOOK_EXPR}|(?<!查|观|阅)看[^，,；;。！？!?\\n]{1,20}(?:而定|再决定|再定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|再说)|(?:等|待)[^，,；;。！？!?\\n]{0,16}(?:结果|验证|测试|试跑|评估|审批|反馈|意见|确认|复核|灰度|压测)(?:出来|通过|完成)?(?:后)?再|if\\s+it\\s+works|see\\s+how\\s+it\\s+goes|depends?\\s+on\\b|subject\\s+to\\b|provided\\s+that\\b|as\\s+long\\s+as\\b|assuming\\b|unless\\b|pending\\s+(?:test|verification|run|review)\\s+results?)`,
  'i'
);
const TENTATIVE_TAIL_RE = new RegExp(
  `^[，,；;\\s]*(?:(?:但|但是|不过|前提是|具体|最终|还|仍|先|还要|要|需要|仍需|仍要)[^。！？!?\\n]{0,10})?(?:看看结果|再说|再看|再定|再决定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|待定|看情况|看效果再|前提(?:是|为)|除非|只要|如果|取决于|${VIS_COND_EXPR}|(?<!查|观|阅)看(?:验证|测试|运行|试跑)?(?:结果|情况|效果)(?:再|而定|决定)|${DEFER_LOOK_EXPR}|(?<!查|观|阅)看[^，,；;。！？!?\\n]{1,20}(?:而定|再决定|再定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|再说)|(?:等|待)[^，,；;。！？!?\\n]{0,16}(?:结果|验证|测试|试跑|评估|审批|反馈|意见|确认|复核|灰度|压测)|if\\s+it\\s+works|see\\s+how\\s+it\\s+goes|depends?\\s+on\\b|subject\\s+to\\b|provided\\s+that\\b|assuming\\b|unless\\b|pending\\b)`,
  'i'
);
const DO_NOT_SAVE_RE = /不(?:要|用|必)(?:保存|记住)|do\s+not\s+(?:remember|save)/i;
const SELF_CONTAINED_TEMP_TARGET_RE = /(?:这次|本次|本轮|这轮|这一轮|这一次|当前|临时|测试|验证|调试|试跑|日志|结果)/i;
const EXPLICIT_NEW_DURABLE_RE =
  /(?:以后请|以后统一|我的偏好是|我偏好|我习惯|我叫|我的名字|我们(?:已经|已)?决定|最终决定|长期约定|from\s+now\s+on|going\s+forward)/i;
const EXPLICIT_PREF_HEAD_RE = /^(?:请记住\s*[:：，,]?\s*)?(?:以后请|我的偏好是|我偏好|我习惯)/;
const STANDING_WORKFLOW_STEP_RE =
  /(?:在|每次|每回|每轮|每逢|凡是)[^，,；;。！？!?\n]{1,14}(?:前|后|时)|(?:提交|发版|发布|上线|合并|部署|重构|修改|回答|回复|交付|验收|评审|复盘|结束|开始|运行|执行)(?:之?前|之?后|时)/;
const BARE_WORKFLOW_PREFIX_RE =
  /^(?:请记住\s*[:：，,]?\s*)?(?:以后请|我的偏好是|我偏好|我习惯)?(?:在|每次|每回|每轮|每逢|凡是)?[^，,；;。！？!?\n]{1,14}(?:之?前|之?后|时)$/;
const EXPLICIT_DEFERRAL_OVERRIDE_RE = new RegExp(
  `(?:取决于|前提(?:是|为)|除非|只要|如果|假如|假设|若是|${VIS_COND_EXPR}|(?:等|待)[^，,；;。！？!?\\n]{0,16}(?:结果|验证|测试|试跑|评估|审批|反馈|意见|确认|复核|灰度|压测)(?:出来|通过|完成)?(?:后)?再(?:正式|最终)?(?:定|决定|拍板|确认|敲定|说|看|议|启用|采用|推行|落地|推广|生效|评估|调整|讨论|$)|再说|再看|再定|再决定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|待定|暂定|未定|看情况|看效果再|是否同意|能否通过|能不能通过|是否采用|是否启用|是否推行|是否落地|if\\s+it\\s+works|see\\s+how\\s+it\\s+goes|depends?\\s+on\\b|subject\\s+to\\b|provided\\s+that\\b|as\\s+long\\s+as\\b|assuming\\b|unless\\b|pending\\b)`,
  'i'
);
const DEPENDENT_LEADIN =
  '(?:(?:但|但是|不过|然而|只是|具体|最终|实际|后续|目前|现在|暂时|仍|仍然|还是|还|也|都|均|主要|基本|原则上|整体上|这|这个|该(?:方案|模板|架构|安排|决定|约定)|它|是否(?:采用|启用|推行|落地|执行|实施))\\s*)*';
const VIS_COND_HEAD_EXPR =
  '(?:(?:要|需|还要|还得|还需|仍需|仍要|需要|将|应)\\s*)?视(?![频图觉线角野窗听力为作察同化界标距轴效网点源仪镜])(?:[^，,；;。！？!?\\n]{1,20}(?:而定|决定)|[^，,；;。！？!?\\n]{0,4}(?:情况|结果|反馈|表现|效果)(?=$|[，,；;。！？!?\\n]|(?:再|来|确定|调整|安排|处理)))';
const DEPENDENT_CONDITION_HEAD_RE = new RegExp(
  `^${DEPENDENT_LEADIN}(?:前提(?:是|为)|除非|取决于|${VIS_COND_HEAD_EXPR}|${DEFER_LOOK_EXPR}|(?:要|得|先)看(?:一?[下眼遍次])?[^，,；;。！？!?\\n]{0,20}(?:结果|情况|效果|反馈|能否|是否|会不会|能不能|而定|再定|再决定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|再说)|(?:等|待)[^，,；;。！？!?\\n]{0,16}(?:结果|验证|测试|试跑|评估|审批|反馈|意见|确认|复核|灰度|压测)(?:出来|通过|完成)?(?:后)?再|看情况|看效果再|暂定|待定|未定|再说|再看|再决定|再拍板|${DEFER_RECONFIRM_EXPR}|再敲定|provided\\s+that\\b|subject\\s+to\\b|unless\\b|depends?\\s+on\\b)`,
  'i'
);
const DECISION_CLAUSE_RE =
  /(?:我们(?:已经|已)?决定|最终决定|方案定为|(?:我们|长期)约定|^约定(?:为|是|如下)?|约定(?:为|是|如下)|以后统一(?:用|使用|采用)|(?:(?:we|i)\s+)?(?:finally\s+)?decided\s+to\s+|(?:going\s+forward|from\s+now\s+on)\b)/i;
const UNCHANGED_PREF_RE = /不变|保持原样|照旧|unchanged\b/i;
const COMMITMENT_OR_PREF_CLAUSE_RE =
  /(?:我们(?:已经|已)?决定|最终决定|方案定为|长期约定|约定(?:为|是|如下)?|以后请|以后统一|我的偏好是|我偏好|我习惯|(?:(?:we|i)\s+)?(?:finally\s+)?decided\s+to\s+|going\s+forward|from\s+now\s+on)/i;
const LEADIN_ONLY_RE = /^(?:请记住|记住|注意|另外|顺便|还有)\s*[:：，,]?$/;

function commitment(text: string, pattern: RegExp): string | undefined {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  for (const match of text.matchAll(new RegExp(pattern.source, flags))) {
    const content = match[1]?.trim();
    if (!content) continue;
    const matchEnd = (match.index ?? 0) + match[0].length;
    const rest = text.slice(matchEnd);
    const sentEnd = rest.search(/[。！？!?\n]|\.(?:\s|$)/);
    const tail = sentEnd === -1 ? rest : rest.slice(0, sentEnd);
    if (
      !UNSETTLED_DECISION_RE.test(content) &&
      !UNSETTLED_CLAUSE_RE.test(content) &&
      !isEphemeralTaskInstruction(content) &&
      !isTemporaryMemoryInstruction(content) &&
      !TENTATIVE_TAIL_RE.test(tail)
    ) {
      return content;
    }
  }
  return undefined;
}

export interface DialogueExtractFact {
  category: SemanticCategory;
  content: string;
  importance: number;
}

export interface DialogueExtractResult {
  facts: DialogueExtractFact[];
}

export function isTemporaryMemoryInstruction(text: string): boolean {
  return /(?:仅|只)(?:限|在)?(?:这次|本次|本轮|这轮|这一轮|这一次|当前)|(?:这次|本次|本轮|这轮|这一轮|这一次|当前轮次)(?:[^，,；;。！？!?\n]{0,8}(?:只|仅|先)|任务|对话|回复|验证|测试|执行)|临时(?:要求|偏好|使用|方案|安排)|不(?:要|用|必)(?:保存|记住)|(?:for|in)\s+this\s+(?:task|turn|round|time)\s+only|\bthis\s+(?:task|turn|round|time)\s+only\b|do\s+not\s+(?:remember|save)/i.test(text);
}

function isStandingWorkflowRule(text: string): boolean {
  return (
    STANDING_WORKFLOW_STEP_RE.test(text) &&
    !EXPLICIT_DEFERRAL_OVERRIDE_RE.test(text) &&
    !STRICT_EPHEMERAL_TIME_OR_TRIAL_RE.test(text) &&
    !isTemporaryMemoryInstruction(text)
  );
}

export function isEphemeralTaskInstruction(text: string): boolean {
  if (isStandingWorkflowRule(text)) return false;
  return EPHEMERAL_DECISION_RE.test(text) || /(?:，|,|；|;|\s)(?:看看结果|再说|再看|再定|再决定|再拍板|再确认|再敲定|待定|看情况)(?:$|[。！？!?；;\s])/.test(text);
}

export interface TemporarySentenceAnalysis {
  durableText: string;
  hadTemporaryClause: boolean;
}

interface SentenceClause {
  text: string;
  sepBefore: string;
}

function splitSentenceClauses(body: string): SentenceClause[] {
  const parts = body.split(/([，,；;]\s*)/);
  const clauses: SentenceClause[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const text = (parts[i] ?? '').trim();
    const sepBefore = i > 0 ? (parts[i - 1] ?? '，') : '';
    if (text) clauses.push({ text, sepBefore });
  }
  return clauses;
}

function isCommaSeparated(clause: SentenceClause): boolean {
  return /^[,，]\s*$/.test(clause.sepBefore);
}

function isStandingWorkflowClause(clause: string, previous: SentenceClause | undefined, followsWorkflow: boolean): boolean {
  const hasWorkflowHead = EXPLICIT_PREF_HEAD_RE.test(clause) || DECISION_CLAUSE_RE.test(clause);
  if (hasWorkflowHead && isStandingWorkflowRule(clause)) return true;
  if (previous && COMMITMENT_OR_PREF_CLAUSE_RE.test(previous.text) && isStandingWorkflowRule(clause)) return true;
  return followsWorkflow &&
    !EXPLICIT_DEFERRAL_OVERRIDE_RE.test(clause) &&
    !STRICT_EPHEMERAL_TIME_OR_TRIAL_RE.test(clause) &&
    !isTemporaryMemoryInstruction(clause) &&
    !DO_NOT_SAVE_RE.test(clause) &&
    !LEADING_PROTASIS_RE.test(clause);
}

function shouldDropClause(clause: string, standingWorkflow: boolean, leadingCondition: boolean, trailingCondition: boolean): boolean {
  return isTemporaryMemoryInstruction(clause) ||
    (!standingWorkflow && isEphemeralTaskInstruction(clause)) ||
    leadingCondition || trailingCondition || DO_NOT_SAVE_RE.test(clause);
}

// An anaphoric "不要保存/不要记住/do not remember" tail without an explicit target binds backward across commas.
function doNotSaveStart(clauses: SentenceClause[], dropped: boolean[], index: number): number {
  let start = index;
  while (start > 0 && isCommaSeparated(clauses[start]!) && !dropped[start - 1]) start -= 1;
  return start;
}

// A subjectless dependent head can qualify the adjacent decision across a semicolon.
// Across commas, walk back through undropped bridge clauses to the qualified decision/preference.
function trailingConditionStart(clauses: SentenceClause[], dropped: boolean[], index: number): number {
  let start = index;
  while (start > 0 && !dropped[start - 1]) {
    const previous = clauses[start - 1]!.text;
    if (!isCommaSeparated(clauses[start]!)) {
      const bindsAcrossSemicolon = start === index &&
        DEPENDENT_CONDITION_HEAD_RE.test(clauses[index]!.text) &&
        !EXPLICIT_PREF_HEAD_RE.test(previous) &&
        DECISION_CLAUSE_RE.test(previous);
      return bindsAcrossSemicolon ? start - 1 : start;
    }
    start -= 1;
    if (COMMITMENT_OR_PREF_CLAUSE_RE.test(previous)) break;
  }
  return start;
}

// Lead-in conditions bind forward across comma-conjoined conditions onto the consequent clause.
function leadingConditionEnd(clauses: SentenceClause[], index: number): number {
  let end = index + 1;
  while (end < clauses.length && isCommaSeparated(clauses[end]!)) {
    const next = clauses[end]!.text;
    if (COMMITMENT_OR_PREF_CLAUSE_RE.test(next)) return end + 1;
    if (!CONJOINED_CLAUSE_RE.test(next) && !LEADING_PROTASIS_RE.test(next)) break;
    end += 1;
  }
  return end;
}

function findDroppedClauses(clauses: SentenceClause[]): boolean[] {
  const dropped = new Array<boolean>(clauses.length).fill(false);
  const standingWorkflow = new Array<boolean>(clauses.length).fill(false);
  const leadingTemp = isTemporaryMemoryInstruction(clauses[0]!.text);
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i]!;
    const previous = i > 0 && !dropped[i - 1] && isCommaSeparated(clause) ? clauses[i - 1] : undefined;
    const followsWorkflow = Boolean(previous && standingWorkflow[i - 1]);
    const standing = isStandingWorkflowClause(clause.text, previous, followsWorkflow);
    standingWorkflow[i] = standing;
    const leadingCondition = LEADING_PROTASIS_RE.test(clause.text);
    const trailingCondition = !standing && (
      CONTINGENT_TAIL_RE.test(clause.text) || TENTATIVE_TAIL_RE.test(clause.text) ||
      (i > 0 && DEPENDENT_CONDITION_HEAD_RE.test(clause.text))
    );
    if (shouldDropClause(clause.text, standing, leadingCondition, trailingCondition)) {
      dropped[i] = true;
      // Drop an orphaned timing-only workflow prefix such as "以后请在提交前，先试跑一次".
      if (followsWorkflow && previous && BARE_WORKFLOW_PREFIX_RE.test(previous.text)) dropped[i - 1] = true;
    }
    if (DO_NOT_SAVE_RE.test(clause.text) && !SELF_CONTAINED_TEMP_TARGET_RE.test(clause.text)) {
      dropped.fill(true, doNotSaveStart(clauses, dropped, i), i);
    }
    if (leadingTemp && i > 0 && (!EXPLICIT_NEW_DURABLE_RE.test(clause.text) || UNCHANGED_PREF_RE.test(clause.text))) {
      dropped[i] = true;
    }
    if (trailingCondition) dropped.fill(true, trailingConditionStart(clauses, dropped, i), i);
    if (leadingCondition) dropped.fill(true, i + 1, leadingConditionEnd(clauses, i));
  }
  return dropped;
}

function joinDurableClauses(clauses: SentenceClause[], dropped: boolean[]): string {
  const joined = clauses.filter((_, i) => !dropped[i])
    .map((clause, i) => (i === 0 ? clause.text : `${clause.sepBefore}${clause.text}`))
    .join('')
    .trim();
  return !joined || LEADIN_ONLY_RE.test(joined) ? '' : joined;
}

function stripEphemeralClausesWithFlag(sentence: string): TemporarySentenceAnalysis {
  const match = sentence.match(/^(\s*)([\s\S]*?)([。！？!?\n]+|\.(?=\s|$))?(\s*)$/);
  const leadingSpace = match?.[1] ?? '';
  const body = (match?.[2] ?? sentence).trim();
  const endPunct = match?.[3] ?? '';
  const trailingSpace = match?.[4] ?? '';
  const clauses = splitSentenceClauses(body);
  if (clauses.length === 0) return { durableText: '', hadTemporaryClause: false };

  const dropped = findDroppedClauses(clauses);
  if (!dropped.some(Boolean)) {
    return { durableText: `${leadingSpace}${body}${endPunct}${trailingSpace}`, hadTemporaryClause: false };
  }
  const joined = joinDurableClauses(clauses, dropped);
  return { durableText: joined ? `${joined}${endPunct}${trailingSpace}` : '', hadTemporaryClause: true };
}

export function analyzeTemporarySentences(text: string): TemporarySentenceAnalysis {
  const trimmed = (text || '').trim();
  if (!trimmed) return { durableText: '', hadTemporaryClause: false };
  const sentences = trimmed.match(/(?:[^。！？!?\n.]|\.(?!\s|$))+(?:[。！？!?\n]+|\.(?=\s|$))?\s*/g) ?? [trimmed];
  let hadTemporaryClause = false;
  const kept: string[] = [];
  for (const sentence of sentences) {
    const res = stripEphemeralClausesWithFlag(sentence);
    if (res.hadTemporaryClause) hadTemporaryClause = true;
    if (res.durableText) kept.push(res.durableText);
  }
  return {
    durableText: kept.join('').trim(),
    hadTemporaryClause
  };
}

export function stripTemporarySentences(text: string): string {
  return analyzeTemporarySentences(text).durableText;
}

export function shouldAttemptDialogueExtract(userText: string): boolean {
  const t = stripTemporarySentences(userText);
  if (!t || t.length < 2) return false;
  if (isTrivialChitchat(t)) return false;
  if (isLowValueSemanticContent(t)) return false;
  return hasSemanticSignal(t);
}

function hasSemanticSignal(text: string): boolean {
  return Boolean(commitment(text, DECISION_RE) ?? commitment(text, CONVENTION_RE)) ||
    SEMANTIC_SIGNAL_RE.test(text.replace(OPERATIONAL_SELF_DESCRIPTION_RE, ''));
}

export function parseDialogueExtractJson(text: string): DialogueExtractResult {
  return parseDialogueExtractResponse(text) ?? { facts: [] };
}

function parseDialogueExtractResponse(text: string): DialogueExtractResult | undefined {
  const raw = (text || '').trim().replace(/^```json\s*|```$/g, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const facts = (parsed as { facts?: unknown } | null)?.facts;
  if (!Array.isArray(facts)) return undefined;
  const allowed = new Set(['fact', 'preference', 'entity', 'concept']);
  const out: DialogueExtractFact[] = [];
  for (const f of facts) {
    if (!f || typeof f !== 'object') continue;
    const row = f as Record<string, unknown>;
    const category = String(row.category || '').trim();
    const content = String(row.content || '').trim();
    if (!allowed.has(category) || content.length < 4) continue;
    if (
      /tool_call|<invoke|密钥|password|token\s*=/i.test(content) ||
      isTemporaryMemoryInstruction(content) ||
      isEphemeralTaskInstruction(content)
    ) continue;
    const cleaned = sanitizeSemanticFactContent(content);
    if (!cleaned) continue;
    const importance =
      typeof row.importance === 'number' && row.importance >= 0.4 && row.importance <= 1
        ? row.importance
        : 0.7;
    out.push({
      category: category as SemanticCategory,
      content: cleaned.slice(0, 400),
      importance
    });
    if (out.length >= 5) break;
  }
  return { facts: out };
}

/** Heuristic fallback for explicit identity, preference, and decision evidence. */
export function heuristicExtractDialogueFacts(userText: string): DialogueExtractFact[] {
  const t = stripTemporarySentences(userText);
  if (!shouldAttemptDialogueExtract(t)) return [];
  const facts: DialogueExtractFact[] = [];
  const push = (category: SemanticCategory, content: string, importance: number) => {
    const cleaned = sanitizeSemanticFactContent(content);
    if (
      !cleaned ||
      isTemporaryMemoryInstruction(cleaned) ||
      isEphemeralTaskInstruction(cleaned) ||
      facts.some((f) => f.content === cleaned)
    ) return;
    facts.push({ category, content: cleaned.slice(0, 400), importance });
  };

  const name = t.match(/(?:^|[，。！？；、\s]|请记住)(?:我叫|我的名字(?:是|叫)|我的姓名是|请叫我|称呼我为|叫我)\s*[「"']?([\p{Script=Han}]{2,6}|[A-Za-z][A-Za-z -]{0,30})[」"']?(?=$|[，。！？；、,.!\n])/u)?.[1]?.trim();
  if (name) push('fact', `用户姓名是${name}`, 0.85);

  const job = t.match(/(?:^|[，。！？；、\s]|请记住)(?:我是(?:一名|一个)?|我的职业是)([\p{Script=Han}]{0,8}(?:工程师|设计师|经理|教师|老师|医生|律师|分析师|程序员|学生|研究员))(?=$|[，。！？；、,.!\n])/u)?.[1];
  if (job) push('fact', `用户职业/身份：${job}`, 0.75);

  const pref = t.match(/(?:我的偏好是|我偏好|我习惯|以后请)\s*([^。！？!?；;\n]{2,80})/)?.[1];
  if (pref) push('preference', `用户偏好：${pref.trim()}`, 0.7);
  if (name && /叫我|称呼我/.test(t)) push('preference', `用户希望被称呼为${name}`, 0.8);
  const decision = commitment(t, DECISION_RE);
  if (decision) push('fact', `用户决定：${decision}`, 0.85);
  const convention = commitment(t, CONVENTION_RE);
  if (convention) push('preference', `长期约定：${convention}`, 0.8);
  return facts.slice(0, 5);
}

export const DIALOGUE_EXTRACT_SYSTEM = `你是用户记忆抽取助手。只从本轮对话中提炼「可跨会话复用」的用户侧信息。
输出严格 JSON，不要 markdown 包裹。
维度：preference / fact / entity / concept。
不编造；无合格条目返回 {"facts":[]}；禁止密钥与测试噪声。
只把用户明确敲定的可复用决定记为 fact，把用户确认的长期约定与约束记为 preference 或 fact。
助手文字仅作语境。用户讨论的部署方式、技能名称和工具操作本身不是个人信息或长期约定。不要保存提议、待定方案或一次性执行步骤。
本次任务的临时要求不得保存。用户明确纠正旧事实时，content 用「更正：」开头，完整写出纠正后的事实。`;

export function buildDialogueExtractUserPrompt(params: { userText: string; assistantText?: string }): string {
  const assistant = (params.assistantText || '').trim();
  return [
    '用户本轮：',
    params.userText.slice(0, 1200),
    assistant ? `\n助手本轮（仅作语境）：\n${assistant.slice(0, 800)}` : '',
    '\n请输出 JSON：{ "facts": [ { "category": "...", "content": "...", "importance": 0.7 } ] }'
  ].join('\n');
}

export async function extractDialogueFacts(params: {
  userText: string;
  assistantText?: string;
  completeText?: (input: { system: string; user: string }) => Promise<string> | undefined;
}): Promise<DialogueExtractFact[]> {
  const durableText = stripTemporarySentences(params.userText);
  if (!shouldAttemptDialogueExtract(durableText)) return [];
  const scopedParams = durableText === params.userText ? params : { ...params, userText: durableText };
  if (params.completeText) {
    try {
      const response = params.completeText({
        system: DIALOGUE_EXTRACT_SYSTEM,
        user: buildDialogueExtractUserPrompt(scopedParams)
      });
      const extracted = response === undefined ? undefined : parseDialogueExtractResponse(await response);
      if (extracted) return extracted.facts;
    } catch {
      /* fail-soft → heuristic */
    }
  }
  return heuristicExtractDialogueFacts(durableText);
}
