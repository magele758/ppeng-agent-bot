import { parseTaskMode } from '../../runtime/run-profile.js';
import type { GoalRetargetPatch } from './types.js';
import { GOAL_JUDGE_TIMEOUT_MS } from './judge-budget.js';
import { GOAL_INTAKE_SPLIT_LIMIT } from './settings.js';
import { visibleTaskText } from '../fork-inheritance.js';
import { followupKind } from './followup.js';

export interface GoalMessageIntent {
  kind: 'new_goal' | 'amend_goal' | 'query' | 'pause' | 'resume' | 'cancel' | 'chat';
  goalId?: string;
  text: string;
}
export type GoalIntentProposal = GoalMessageIntent | { kind: 'reprioritize'; goalId?: string; text: string; priority: number };
export type CommanderGoalIntent = GoalIntentProposal
  | { kind: 'replace_goal'; goalId: string; text: string }
  | { kind: 'reorder'; ordered: string[]; text: string }
  | { kind: 'clarify'; text: string }
  | { kind: 'retarget_goal'; goalId: string; text: string; retarget: GoalRetargetPatch };
export interface GoalIntakeContext { id: string; title: string; status: string; priority?: number }
export interface GoalIntentJudgeInput {
  text: string;
  goals: GoalIntakeContext[];
  instructions: string;
  signal: AbortSignal;
}
export type GoalIntentJudge = (input: GoalIntentJudgeInput) => Promise<unknown>;

const targetPattern = /^\s*\[goal:([^\]\s]+)\]\s*/;
export function stripGoalTarget(text: string): { goalRef?: string; rest: string } {
  const target = text.match(targetPattern);
  return target ? { goalRef: target[1], rest: text.slice(target[0].length).trim() } : { rest: text.trim() };
}
const courtesyRequest = /^(?:(?:可以|能不能|能否|可不可以)(?:请|帮我|麻烦)|(?:can|could|would|will)\s+you\b)/i;
const workRequest = /(?:请|帮我|麻烦)[\s\S]{0,24}(?:修复|实现|修改|添加|开发|部署|编写|研究|调查)|^(?:修复|实现|修改|添加|开发|部署|编写)|^(?:(?:please|can you|could you|would you|will you)\s+)?(?:fix|implement|build|deploy|write|investigate|research)\b/i;
function requestsWork(text: string): boolean {
  if (/^(?:部署|开发|修复|实现)?(?:进度|状态)|^(?:deploy(?:ment)?|build|fix)\s+(?:status|progress)\b/i.test(text)) return false;
  return workRequest.test(text) || courtesyRequest.test(text);
}
const informationalQuestion = /^(?:为什么|什么是|请解释|解释一下|如何|怎么|what is\b|why\b|how\b|explain\b)/i;
const controlQuestion = /(?:取消|暂停|停止|继续|恢复|cancel|pause|stop|resume)/i;
function isControlDiscussion(text: string): boolean {
  return controlQuestion.test(text) && (/[?？吗么]/.test(text)
    || /^(?:为什么|如何|怎么|解释|请解释|能否|是否|can\b|could\b|would\b|should\b|how\b|why\b|what\b|explain\b)/i.test(text)
    || /(?:不要|别|不能|无需|不必)\s*(?:取消|暂停|停止)|\b(?:don't|do not|never)\s+(?:cancel|pause|stop)/i.test(text));
}
const zhActionVerb = '(?:执行|运行|读写|读取|写入|写文件|写|创建|推进|修改|更改|改动|改|保存|新增|更新|删除|部署|发布|重启|发送|外发|发|提交|安装|迁移|重构|修复|实现|添加|开发|编写|暂停|取消|恢复|继续)';
const zhModalNegator = '(?:不要|不得|禁止|不必|无需|不能|(?:^|(?<=[，,。；;\\s])|(?<=另外|顺便|也|请|千万|绝对))别)';
const zhNegatedAction = new RegExp(
  `(?:${zhModalNegator}(?:(?!只读|但|然后|另外|并|同时|再|而是|而且)[^，,。；;\\n])*?|不)${zhActionVerb}(?:(?!但|然后|另外|并|同时|再|而是|而且)[^，,。；;\\n])*`,
  'g'
);
function isPureNegatedReadOnlyClause(clause: string): boolean {
  const cleaned = clause
    .replace(/^(?:(?:另外|顺便|而且|并且|同时|also\s+)\s*)+/i, '')
    .replace(/^(?:也|请|千万|绝对)\s*/, '')
    .trim()
    .replace(/[。.!！]+$/, '')
    .trim();
  if (!cleaned) return false;
  const stripped = cleaned
    .replace(zhNegatedAction, '')
    .replace(/\b(?:do not|don't|never|must not)\b(?:(?!\b(?:but|then|also|instead|and)\b)[^.,;\n])*/gi, '')
    .replace(/[，,、；;\s]+/g, '');
  return stripped.length === 0;
}
/** An explicit read-only boundary is authoritative only without a positive work/control clause. */
function isExplicitReadOnlyRequest(raw: string): boolean {
  const text = raw.replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|「[^」]*」|"[^"\n]*"/g, '').replace(/^\s*>.*$/gm, '');
  const positive = text
    .replace(zhNegatedAction, '')
    .replace(/\b(?:do not|don't|never|must not)\b(?:(?!\b(?:but|then|also|instead|and)\b)[^.,;\n])*/gi, '')
    .replace(/(?:更新|部署|发布|构建)(?:后的|前的|版本|状态|结果|记录|日志)/g, '已有信息');
  if (!/只读|\bread[- ]only\b/i.test(positive)) return false;
  return !/(?:不要|不得|禁止|别|不)只读|\bnot\s+(?:a\s+)?read[- ]only\b|追加要求|补充要求|补充约束|优先级|置顶|重排|排到|改成|换成|替换为|优先处理|调高|调低|保存|写入|写文件|读写|创建|推进|更新|修改|修复|实现|添加|开发|编写|部署|迁移|重构|提交|发布|删除|安装|重启|发送|暂停|取消|恢复|继续|\b(?:priority|reorder|persist|edit|change|upgrade|stop|save|write|create|update|modify|fix|implement|add|build|deploy|migrate|refactor|commit|publish|delete|remove|install|restart|send|pause|cancel|resume)\b/i.test(positive);
}

function shortFollowupKind(text: string, targeted: boolean): 'query' | 'chat' | undefined {
  if (targeted) return undefined;
  if (isResponseLanguagePreference(text)) return 'chat';
  if (/^(?:(?:这个|这件事|事情|任务|现在|都|已经|到底|你|目前)\s*)*(?:好了吗|好了没|搞完了没|搞完了吗|做完了没|做完了吗|干完了没|干完了吗|在干嘛|还差什么|还有什么没做完的)[？?！!。.\s]*$/.test(text)) return 'query';
  if (/^(?:回复|回答|说)(?:再|请)?(?:简单|简短|简洁|短|清楚)[\s\S]{0,100}$/.test(text) && !requestsWork(text)
    && !/新增|添加|再加|修改|修复|开发|实现|生成|创建|保存|提交|删除|运行|部署|发送|\b(?:add|fix|build|save|send|run|create)\b/i.test(text)) return 'chat';
  if (isExplicitReadOnlyRequest(text)) return 'query';
  return undefined;
}

function isResponseLanguagePreference(text: string): boolean {
  return /^(?:(?:以后|今后|接下来|请|只|都)\s*)*(?:用|使用)(?:中文|英文|英语|汉语)(?:回复|回答|答复)(?:我)?[！!。.\s]*$/.test(text)
    || /^(?:please\s+)?(?:always\s+)?(?:reply|respond|answer)\s+(?:to me\s+)?in\s+(?:chinese|english)(?:\s+from now on)?[!.\s]*$/i.test(text);
}

/** HTTP media placeholder with no task text. Real requests that mention images stay goals. */
function isBareMediaPlaceholder(text: string): boolean {
  return /^\((?:image|attachment)\)$/i.test(text);
}
function isOpeningChat(text: string): boolean {
  if (!text || isBareMediaPlaceholder(text)) return true;
  return /^(?:谢谢|多谢|好的|收到|你好|thanks?|thank you|hello|hi)[！!。.\s]*$/i.test(text);
}

/** Explicit targeting wins; unresolved references are left for the service to clarify. */
export function classifyGoalMessage(raw: string): GoalMessageIntent {
  const target = raw.match(targetPattern);
  const text = (target ? raw.slice(target[0].length) : raw).trim();
  const base = { ...(target ? { goalId: target[1]! } : {}), text };
  if (isOpeningChat(text)) return { kind: 'chat', ...base };
  const followup = shortFollowupKind(text, !!target);
  if (followup) return { kind: followup, ...base };

  if (isStatusQueryMessage(text)) return { kind: 'query', ...base };
  const workVerb = text.search(/修复|修改|实现|开发|添加|分析|研究|检查|调查|说明|编写|设计|\b(?:fix|modify|add|build|implement|analy[sz]e|investigate)\b/i);
  const controlVerb = text.search(controlQuestion);
  if (isControlDiscussion(text) && !(requestsWork(text) && workVerb >= 0 && controlVerb > workVerb)) return { kind: 'chat', ...base };
  if (workVerb >= 0 && controlVerb > workVerb) return { kind: target ? 'amend_goal' : 'new_goal', ...base };
  if (/(取消|不用做了|别做了)/.test(text) && !/(取消按钮|取消功能)/.test(text)
    || /^(?:please\s+)?cancel\b/i.test(text)) return { kind: 'cancel', ...base };
  if (/(暂停|先停|停一下)/.test(text) && !/(暂停按钮|暂停功能)/.test(text)
    || /^(?:please\s+)?pause\b/i.test(text)) return { kind: 'pause', ...base };
  if (/^(继续|恢复|(?:please\s+)?resume\b)/i.test(text)) return { kind: 'resume', ...base };
  if (target || /(刚才|那个|这项|原来).*(不要|别|改|增加|保持)|别改|不要改|追加约束|\b(instead|keep unchanged|don't change|do not change)\b/i.test(text)) {
    return { kind: 'amend_goal', ...base };
  }
  if (requestsWork(text)) return { kind: 'new_goal', ...base };
  if (/^(为什么|什么是|请解释|解释一下|what is|why\b|explain\b)/i.test(text) || /[?？]$/.test(text)) return { kind: 'chat', ...base };
  if (isCoordinationInstruction(text)) return { kind: 'chat', ...base };
  return { kind: 'new_goal', ...base };
}
function asksParallelAgents(text: string): boolean {
  return /分多个\s*agent|多个子代理|多个代理|multiple agents|parallel agents/i.test(text);
}
function isCoordinationInstruction(text: string): boolean {
  if (/(?:创建|写入|修复|实现|修改|添加|开发|部署|编写|分析|提升)/.test(text)) return false;
  return /(?:并行推进|不要把[\s\S]{0,16}收成一个目标|各自保留真实文件)/.test(text)
    || /^(?:请)?同时完成[\s\S]{0,16}独立的事[。.!！]?$/.test(text.trim())
    || asksParallelAgents(text);
}

function independentClause(text:string,piece:string):boolean {
  return /(?:独立的事|独立任务|independent tasks|分多个\s*agent|多个子代理|多个代理|multiple agents|parallel agents)/i.test(text)
    && !/^(?:然后|再|必须|不要|then\b|verify\b|do not\b)/i.test(piece.trim());
}
function fallbackClauses(text:string):string[] {
  const pieces = text.split(/(?:[；;\n]+|[，,]\s*(?=另外|顺便|然后|先|再|暂停|取消|恢复|继续)|\s+and\s+(?=then\b|pause\b|cancel\b|resume\b|also\b))/i).filter(Boolean);
  const clauses: string[] = [];
  for (const piece of pieces) {
    const previous = clauses.at(-1);
    const separate = independentClause(text,piece) || /^(?:另外|顺便|also\b)/i.test(piece.trim())
      || ['pause', 'cancel', 'resume', 'query'].includes(classifyGoalMessage(piece).kind)
      || (previous && ['pause', 'cancel', 'resume', 'query'].includes(classifyGoalMessage(previous).kind));
    if (!previous || separate) clauses.push(piece);
    else {
      const start = text.indexOf(previous);
      clauses[clauses.length - 1] = text.slice(start, text.indexOf(piece, start + previous.length) + piece.length);
    }
  }
  return clauses;
}

function explicitGoalAmend(raw: string, goals: GoalIntakeContext[]): GoalIntentProposal | undefined {
  const named = goals.filter(goal => raw.includes(goal.id));
  if (named.length !== 1) return undefined;
  if (!/(追加要求|补充要求|补充约束|必须额外|不要重做)/.test(raw)) return undefined;
  return { kind: 'amend_goal', goalId: named[0]!.id, text: raw.trim() };
}
export function fallbackIntents(raw: string, goals: GoalIntakeContext[]): GoalIntentProposal[] {
  const namedAmend = explicitGoalAmend(raw, goals);
  if (namedAmend) return [namedAmend];
  if (!targetPattern.test(raw) && isExplicitReadOnlyRequest(raw)) return [classifyGoalMessage(raw)];
  const explicit = raw.match(targetPattern);
  const text = (explicit ? raw.slice(explicit[0].length) : raw).trim();
  const clauses = fallbackClauses(text);
  // Overly complex messages stay intact for semantic interpretation instead of losing clauses.
  if (clauses.length > GOAL_INTAKE_SPLIT_LIMIT) return [classifyGoalMessage(raw)];
  return (clauses.length ? clauses : ['']).map(clause => {
    const clean = clause.replace(/^(?:另外|顺便|然后|then\s+|also\s+)\s*/i, '').trim();
    const parsed = classifyGoalMessage(`${explicit?.[0] ?? ''}${clean}`);
    const matches = goals.filter(goal => goal.title.trim().length >= 2 && clean.toLowerCase().includes(goal.title.trim().toLowerCase()));
    const named = explicit?.[1] ?? (matches.length === 1 ? matches[0]!.id : undefined);
    if (!isControlDiscussion(clean) && !/[?？吗么]/.test(clean) && /(?:提高|降低|调高|调低|提升|优先处理).*优先级|(?:提高|降低|调高|调低|提升).*优先|\b(?:raise|lower|increase|decrease)\b.*\bpriority\b/i.test(clean)) {
      const current = goals.find(goal => goal.id === named)?.priority ?? 0;
      const delta = /降低|调低|\b(?:lower|decrease)\b/i.test(clean) ? -1 : 1;
      return { kind: 'reprioritize', text: clean, ...(named ? { goalId: named } : {}), priority: current + delta };
    }
    return parsed.kind === 'new_goal' || parsed.kind === 'chat' ? parsed : { ...parsed, ...(named ? { goalId: named } : {}) };
  });
}

const commanderRef = '(?:g[0-9]+|goal_[a-z0-9_-]+)';
const commanderTarget = '(?:\\[goal:|\x60)?(' + commanderRef + ')(?:\\]|\x60)?';
const commanderEdits = [
  ['replace_goal', new RegExp('^(?:(?:把|将)\\s*)?' + commanderTarget + '\\s*(?:改成|换成|替换为|重做为)\\s*[：:]?\\s*([\\s\\S]+)$', 'i')],
  ['replace_goal', new RegExp('^取消\\s*' + commanderTarget + '\\s*[，,]?\\s*(?:然后|再)?(?:重做|重新做|改做|改成)\\s*[：:]?\\s*([\\s\\S]+)$', 'i')],
  ['replace_goal', new RegExp('^replace\\s+' + commanderTarget + '\\s+with\\s+([\\s\\S]+)$', 'i')],
  ['amend_goal', new RegExp('^(?:(?:给|对)\\s*)?' + commanderTarget + '\\s*(?:追加|补充|增加|添加)(?:约束|要求|条件)?\\s*[：:]?\\s*([\\s\\S]+)$', 'i')],
  ['amend_goal', new RegExp('^amend\\s+' + commanderTarget + '\\s+(?:with\\s+)?([\\s\\S]+)$', 'i')],
] as const;
const reorderPair = new RegExp('^(?:先(?:把|将)?\\s*(?:做|处理|跑|执行|完成)?\\s*|do\\s+)' + commanderTarget + '\\s*(?:做完|完成|处理完|跑完)?\\s*[，,、]?\\s*(?:然后|接着|再|后|then(?:\\s+do)?|before)\\s*(?:把|将)?\\s*(?:做|处理|跑|执行|完成)?\\s*' + commanderTarget + '\\s*(?:做完|完成|处理完|跑完)?$', 'i');
const reorderBefore = new RegExp('^(?:(?:把|将)\\s*)?' + commanderTarget + '\\s*(?:排到|放到|移到|调到)\\s*' + commanderTarget + '\\s*(?:前面|之前)$', 'i');
const reorderFront = new RegExp('^(?:(?:把|将)\\s*)?' + commanderTarget + '\\s*(?:(?:排到|放到|移到|调到|提至)(?:最前面|最前|队首|第一位|顶部)|置顶)$', 'i');
const reorderFrontEn = new RegExp('^(?:move|put)\\s+' + commanderTarget + '\\s+to (?:the )?(?:front|top)$', 'i');
const stackQuery = /^(?:(?:看看?|看下|查看|列出|显示)\s*)?(?:当前)?(?:任务栈|任务列表)[？?]?$/;
const commanderControl = /^(取消|暂停|先停|继续|恢复|cancel\b|pause\b|resume\b)\s*/i;
const exactCommanderTarget = new RegExp('^' + commanderTarget + '$', 'i');
const commanderReferences = new RegExp('(?<![a-z0-9_])' + commanderRef + '(?![a-z0-9_-])', 'gi');
const retargetMode = 'computer|browser|auto|deep_research|planner|teams|fast|dynamic_workflow|standard';
const retargetStrategy = 'subagent|bot_delegate|ptc|team_dag|swarm|orchestrator|self_heal|evolution|factory|direct';
const zhModeRetarget = new RegExp('^(?:(?:把|将)\\s*)?' + commanderTarget + '\\s*(?:改成|换成|切换成|切换为|设为|设置为)\\s*(' + retargetMode + ')\\s*模式$', 'i');
const enModeRetarget = new RegExp('^(?:switch|set|change)\\s+' + commanderTarget + '\\s+(?:to|into)\\s+(' + retargetMode + ')\\s+mode$', 'i');
const zhStrategyRetarget = new RegExp('^(?:(?:把|将)\\s*)?' + commanderTarget + '\\s*(?:的)?策略\\s*(?:改成|换成|设为|设置为)\\s*(' + retargetStrategy + ')$', 'i');
const enStrategyRetarget = new RegExp('^(?:switch|set|change)\\s+' + commanderTarget + '\\s+strategy\\s+to\\s+(' + retargetStrategy + ')$', 'i');
const zhSteerRetarget = new RegExp('^(?:告诉|跟)\\s*' + commanderTarget + '\\s*(?:说|去)?\\s*[:：]?\\s*(\\S[\\s\\S]*)$');
const enSteerRetarget = new RegExp('^tell\\s+' + commanderTarget + '\\s+to\\s+(\\S[\\s\\S]*)$', 'i');
const modeCueRe = new RegExp('(?:改成|换成|切换成|切换为|设为|设置为|switch|set|change)[\\s\\S]{0,48}(?:' + retargetMode + ')\\s*(?:模式|(?:mode)\\b)', 'i');
const strategyCueRe = /策略\s*(?:改成|换成|设为|设置为)|\bstrategy\s+to\s+/i;
const goalRefRe = /(?<![a-z0-9_])(?:g[0-9]+|goal_[a-z0-9_-]+)(?![a-z0-9_-])/gi;
const embeddedControlCue = /(?:取消|暂停|先停|停一下|不用做了|别做[\s\S]{0,16}了|继续|恢复|\b(?:cancel|pause|stop|resume)\b)/i;
const controlButtonPhrase = /(?:取消按钮|取消功能|暂停按钮|暂停功能)/;

function hasEmbeddedControlCue(text: string): boolean {
  if (isControlDiscussion(text) || controlButtonPhrase.test(text)) return false;
  if (!embeddedControlCue.test(text)) return false;
  const workVerb = text.search(/修复|修改|实现|开发|添加|分析|研究|检查|调查|说明|编写|设计|\b(?:fix|modify|add|build|implement|analy[sz]e|investigate)\b/i);
  const controlVerb = text.search(embeddedControlCue);
  return !(workVerb >= 0 && controlVerb > workVerb);
}

function referencedGoals(text: string): string[] {
  goalRefRe.lastIndex = 0;
  return text.match(goalRefRe) ?? [];
}
function retargetCue(text: string): boolean {
  return modeCueRe.test(text) || strategyCueRe.test(text) || /^(?:告诉|跟)(?!\s*(?:g\d+|goal_))/i.test(text) || /^tell\b(?!\s+(?:g\d+|goal_))/i.test(text);
}
function untargetedRetarget(text: string): boolean {
  const refs = referencedGoals(text);
  if (refs.length > 1) return retargetCue(text) || /告诉|\btell\b/i.test(text);
  if (refs.length === 1) return false;
  return retargetCue(text);
}
function modeRetarget(text: string): CommanderGoalIntent | undefined {
  const match = text.match(zhModeRetarget) ?? text.match(enModeRetarget);
  const mode = match?.[2] ? parseTaskMode(match[2].toLowerCase()) : undefined;
  if (!match?.[1] || !mode) return undefined;
  return { kind: 'retarget_goal', goalId: match[1], text, retarget: { desiredTaskMode: mode } };
}
function strategyRetarget(text: string): CommanderGoalIntent | undefined {
  const match = text.match(zhStrategyRetarget) ?? text.match(enStrategyRetarget);
  if (!match?.[1] || !match[2]) return undefined;
  return { kind: 'retarget_goal', goalId: match[1], text, retarget: { strategy: match[2].toLowerCase() } };
}
function steerBodyOk(body: string): boolean {
  return !/^(?:取消|暂停|继续|恢复|cancel|pause|resume)\b/i.test(body.trim());
}
function steerRetarget(text: string): CommanderGoalIntent | undefined {
  const match = text.match(zhSteerRetarget) ?? text.match(enSteerRetarget);
  const body = match?.[2]?.trim();
  if (!match?.[1] || !body || !steerBodyOk(body)) return undefined;
  return { kind: 'retarget_goal', goalId: match[1], text, retarget: { steer: body } };
}
function directedRetarget(text: string): CommanderGoalIntent | undefined {
  return modeRetarget(text) ?? strategyRetarget(text) ?? steerRetarget(text);
}
function matchRetarget(text: string): CommanderGoalIntent | undefined {
  const clean = text.replace(/[。.!！?\s]+$/g, '').trim();
  const directed = directedRetarget(clean);
  if (directed) return directed;
  if (!untargetedRetarget(clean)) return undefined;
  return { kind: 'clarify', text: clean };
}
function commanderEdit(text: string): CommanderGoalIntent | undefined {
  const retarget = matchRetarget(text);
  if (retarget) return retarget;
  for (const [kind, pattern] of commanderEdits) {
    const match = text.match(pattern);
    if (match?.[2]?.trim()) return { kind, goalId: match[1]!, text: match[2].trim() };
  }
  return undefined;
}

function commanderReorder(text: string): CommanderGoalIntent | undefined {
  const pair = text.match(reorderPair) ?? text.match(reorderBefore);
  if (pair) return { kind: 'reorder', ordered: [pair[1]!, pair[2]!], text };
  const front = text.match(reorderFront) ?? text.match(reorderFrontEn);
  if (front) return { kind: 'reorder', ordered: [front[1]!], text };
  return undefined;
}

function commanderControlOrQuery(text: string): CommanderGoalIntent | undefined {
  const refs = text.match(commanderReferences);
  if (!refs) return undefined;
  const control = text.match(commanderControl);
  if (control && !isControlDiscussion(text)) {
    const target = text.slice(control[0].length).trim().match(exactCommanderTarget);
    if (!target) return { kind: 'clarify', text };
    const kind = /^(取消|cancel)$/i.test(control[1]!) ? 'cancel' : /^(暂停|先停|pause)$/i.test(control[1]!) ? 'pause' : 'resume';
    return { kind, goalId: target[1]!, text };
  }
  const classified = classifyGoalMessage(text);
  if (classified.kind === 'query') {
    if (refs.length === 1) return { kind: 'query', goalId: refs[0], text };
    return { kind: 'clarify', text };
  }
  if (classified.kind === 'cancel' || classified.kind === 'pause' || classified.kind === 'resume' || hasEmbeddedControlCue(text)) {
    return { kind: 'clarify', text };
  }
  return undefined;
}

function commanderClause(raw: string): CommanderGoalIntent | undefined {
  const explicit = raw.match(targetPattern);
  const body = (explicit ? raw.slice(explicit[0].length) : raw).trim();
  const bodyText = body.replace(/^(?:(?:请|please\s+|另外|顺便|also\s+)\s*)+/i, '');
  const bodyCommand = bodyText.replace(/[。.!！]+$/, '').trim();
  if (stackQuery.test(bodyCommand)) return { kind: 'query', text: bodyText };
  const bodyMutation = commanderEdit(bodyText) ?? commanderReorder(bodyCommand);
  if (bodyMutation) return bodyMutation;
  if (explicit) {
    // Prefix-targeted edit/reorder (e.g. `[goal:g2] 改成整理 g3 的报告`, `[goal:g2] 排到 g1 前面`).
    const prefixedText = `${explicit[0].trim()} ${bodyText}`.trim();
    const prefixedCommand = `${explicit[0].trim()} ${bodyCommand}`.trim();
    const prefixMutation = commanderEdit(prefixedText) ?? commanderReorder(prefixedCommand);
    if (prefixMutation) return prefixMutation;
  }
  return commanderControlOrQuery(bodyCommand);
}

function releaseCommanderFallback(intent: GoalIntentProposal): CommanderGoalIntent {
  if (intent.kind === 'resume' && !intent.goalId && followupKind(intent.text) === 'continue') {
    return { kind: 'clarify', text: intent.text };
  }
  return releaseSelfContainedBotWork(releaseOpenInquiry(intent));
}

function isConcreteCommander(intent: CommanderGoalIntent | undefined): boolean {
  return Boolean(intent && intent.kind !== 'clarify');
}

const quoteClose: Record<string, string> = { '「': '」', '『': '』', '“': '”', '"': '"', '`': '`' };
const explicitSplitHead = /^[；;\n，,]+\s*(?=另外|顺便|also\b)/i;
const hardSplitHead = /^[；;\n]+/;

function hasMatchingQuote(text: string, from: number, close: string): boolean {
  for (let i = from; i < text.length; i++) {
    const ch = text[i]!;
    if ((close === '"' || close === '`') && ch === '\\' && i + 1 < text.length) { i++; continue; }
    if (ch === close) return true;
  }
  return false;
}

function scanCommanderClauses(text: string, includeCommas = false): Array<{ sep: string; text: string; explicit: boolean }> {
  const items: Array<{ sep: string; text: string; explicit: boolean }> = [];
  let start = 0, sep = '', explicit = false, open: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (open) {
      if ((open === '"' || open === '`') && ch === '\\' && i + 1 < text.length) { i++; continue; }
      if (ch === open) open = undefined;
      continue;
    }
    const close = quoteClose[ch];
    if (close && !(ch === '"' && i > 0 && /\d/.test(text[i - 1]!)) && hasMatchingQuote(text, i + 1, close)) {
      open = close;
      continue;
    }
    const rest = text.slice(i);
    const explicitMatch = rest.match(explicitSplitHead);
    const hardMatch = explicitMatch ? null : rest.match(hardSplitHead);
    const match = explicitMatch ?? hardMatch ?? (includeCommas ? rest.match(/^[，,]+\s*/) : null);
    if (!match) continue;
    const piece = text.slice(start, i);
    if (piece.trim()) items.push({ sep, text: piece, explicit });
    else if (includeCommas && items.length) {
      sep += piece + match[0];
      start = i + match[0].length;
      i = start - 1;
      continue;
    }
    sep = match[0];
    explicit = Boolean(explicitMatch);
    start = i + sep.length;
    i = start - 1;
  }
  const tail = text.slice(start);
  if (tail.trim()) items.push({ sep, text: tail, explicit });
  return items;
}

/** Find extra running-turn comma boundaries while leaving quoted payloads intact. */
export function splitRunningGoalClauses(text: string, split: (before: string, after: string) => boolean): string[] {
  const clauses: string[] = [];
  for (const item of scanCommanderClauses(text, true)) {
    const previous = clauses.at(-1);
    if (previous === undefined || (/^[，,]/.test(item.sep) && split(previous, item.text))) clauses.push(item.text);
    else clauses[clauses.length - 1] = previous + item.sep + item.text;
  }
  return clauses;
}

function splitCommanderClauses(text: string): string[] {
  const items = scanCommanderClauses(text);
  if (items.length <= 1) return [text];
  const hasExplicit = items.some(item => item.explicit);
  if (!hasExplicit && !items.some(item => isConcreteCommander(commanderClause(item.text)))) return [text];
  const merged: string[] = [];
  for (const item of items) {
    const prev = merged.at(-1);
    const prevCommander = prev ? commanderClause(prev) : undefined;
    const itemCommander = commanderClause(item.text);
    const prevIsEdit = prevCommander?.kind === 'replace_goal' || prevCommander?.kind === 'amend_goal';
    const shouldMerge = Boolean(prev) && !item.explicit && !isConcreteCommander(itemCommander)
      && (prevIsEdit || !isConcreteCommander(prevCommander));
    if (shouldMerge) merged[merged.length - 1] = `${prev}${item.sep}${item.text}`;
    else merged.push(item.text.trim());
  }
  return merged;
}

/** Short aliases and reorder commands are available only in canonical Bot intake. */
export function classifyCommanderGoalIntents(raw: string, goals: GoalIntakeContext[]): CommanderGoalIntent[] | undefined {
  const text = visibleTaskText(raw);
  // Split independent requests, but keep a correction's payload and a pairwise order together.
  const wholeReadOnly = !targetPattern.test(text) && isExplicitReadOnlyRequest(text);
  const independent = splitCommanderClauses(text);
  const intents = independent.map(commanderClause);
  if (!intents.some(Boolean)) return undefined;
  const classified = independent.flatMap((clause, index) => {
    const commander = intents[index];
    if (commander) return [commander];
    if (isPureNegatedReadOnlyClause(clause)) return [{ kind: 'chat' as const, text: clause.trim() }];
    const items = fallbackIntents(clause, goals).map(releaseCommanderFallback);
    return wholeReadOnly ? items.map(item => (item.kind === 'new_goal' ? { kind: 'chat' as const, text: item.text } : item)) : items;
  });
  return classified.length <= GOAL_INTAKE_SPLIT_LIMIT ? classified : [{ kind: 'clarify', text }];
}

const JUDGE_KINDS = new Set(['new_goal', 'amend_goal', 'query', 'pause', 'resume', 'cancel', 'reprioritize', 'chat']);
const JUDGE_INSTRUCTIONS = 'Return JSON {intents:[{kind,goalId?,text,priority?}]}. kinds: new_goal, amend_goal, query, pause, resume, cancel, reprioritize, chat. Split only independent deliverables or explicit controls; keep sequential steps, verification and constraints together with their antecedents. Preserve the full deliverable of combined investigate-and-fix requests. Polite requests and question marks do not make actionable work a chat; text must be an exact nonempty excerpt of the message. Queries and discussion of controls are never control requests. Preserve explicit [goal:id] targeting. Use only supplied goal IDs; omit goalId when ambiguous. Do not infer cancellation or completion. priority must be an integer for reprioritize.';

function judgeSkipped(judge: GoalIntentJudge | undefined, raw: string, fallback: GoalIntentProposal[]): boolean {
  return !judge || raw.length > 12000 || fallback.every(intent => intent.kind === 'query' || (intent.kind === 'chat' && (!/[?？]/.test(intent.text) || isControlDiscussion(intent.text) || informationalQuestion.test(intent.text))));
}
function outputTooLarge(output: unknown): boolean {
  return typeof output === 'string' && output.length > 16000;
}
function parsedJudge(output: unknown): { intents?: unknown[] } {
  if (typeof output !== 'string') return output as { intents?: unknown[] };
  return JSON.parse(output) as { intents?: unknown[] };
}
function usableIntents(decoded: { intents?: unknown[] } | null | undefined): unknown[] | undefined {
  if (!decoded || !Array.isArray(decoded.intents)) return undefined;
  if (!decoded.intents.length || decoded.intents.length > GOAL_INTAKE_SPLIT_LIMIT) return undefined;
  return decoded.intents;
}
function intentTextOk(item: { kind?: string; text?: unknown } | null, raw: string): boolean {
  return !!item && JUDGE_KINDS.has(String(item.kind)) && typeof item.text === 'string' && !!item.text.trim() && raw.includes(item.text);
}
function intentGoalOk(item: { goalId?: unknown }, goals: GoalIntakeContext[]): boolean {
  if (item.goalId === undefined) return true;
  return typeof item.goalId === 'string' && goals.some(goal => goal.id === item.goalId);
}
function intentKindOk(item: { kind: string }, baseline: GoalMessageIntent): boolean {
  if (baseline.kind === 'query' && item.kind !== 'query') return false;
  if (baseline.kind === 'chat' && item.kind !== 'chat' && (isControlDiscussion(baseline.text) || informationalQuestion.test(baseline.text) || !/[?？]/.test(baseline.text) || !['new_goal', 'amend_goal'].includes(item.kind))) return false;
  return !['pause', 'cancel', 'resume'].includes(item.kind) || baseline.kind === item.kind;
}
function priorityOk(item: { kind: string; priority?: number }): boolean {
  if (item.kind !== 'reprioritize') return true;
  return Number.isSafeInteger(item.priority) && Math.abs(item.priority!) <= 100;
}
function proposalFrom(item: { kind: GoalIntentProposal['kind']; text: string; goalId?: string; priority?: number }): GoalIntentProposal {
  return { kind: item.kind, text: item.text, ...(item.goalId ? { goalId: item.goalId } : {}), ...(item.kind === 'reprioritize' ? { priority: item.priority! } : {}) } as GoalIntentProposal;
}
function confirmedProposal(item: { kind: string; text: string; goalId?: string; priority?: number }, explicit: string | undefined): GoalIntentProposal | undefined {
  const baseline = classifyGoalMessage(item.text);
  if (explicit && item.goalId !== explicit) return undefined;
  if (!intentKindOk(item, baseline) || !priorityOk(item)) return undefined;
  return proposalFrom(item as { kind: GoalIntentProposal['kind']; text: string; goalId?: string; priority?: number });
}
function judgeProposal(item: { kind?: string; text?: string; goalId?: string; priority?: number } | null, raw: string, goals: GoalIntakeContext[], explicit: string | undefined): GoalIntentProposal | undefined {
  if (!item || !intentTextOk(item, raw) || !intentGoalOk(item, goals)) return undefined;
  return confirmedProposal(item as { kind: string; text: string; goalId?: string; priority?: number }, explicit);
}
function collectJudgeProposals(intents: unknown[], raw: string, goals: GoalIntakeContext[]): GoalIntentProposal[] | undefined {
  const explicit = raw.match(targetPattern)?.[1];
  const proposals: GoalIntentProposal[] = [];
  for (const item of intents) {
    const proposal = judgeProposal(item as { kind?: string; text?: string; goalId?: string; priority?: number } | null, raw, goals, explicit);
    if (!proposal) return undefined;
    proposals.push(proposal);
  }
  return proposals;
}
function keepsFallbackClauses(fallback: GoalIntentProposal[], proposals: GoalIntentProposal[]): boolean {
  if (fallback.length <= 1 && fallback[0]?.kind !== 'new_goal') return true;
  return !fallback.some(intent => !proposals.some(proposal => proposal.text.includes(intent.text)));
}
function proposalsForOutput(raw: string, goals: GoalIntakeContext[], fallback: GoalIntentProposal[], output: unknown): GoalIntentProposal[] | undefined {
  if (outputTooLarge(output)) return undefined;
  const intents = usableIntents(parsedJudge(output));
  if (!intents) return undefined;
  const proposals = collectJudgeProposals(intents, raw, goals);
  if (!proposals || !keepsFallbackClauses(fallback, proposals)) return undefined;
  return proposals;
}
function raceGoalJudge(raw: string, goals: GoalIntakeContext[], judge: GoalIntentJudge, controller: AbortController, remember: (timer: ReturnType<typeof setTimeout>) => void): Promise<unknown> {
  return Promise.race([
    judge({ text: raw, goals: goals.slice(0, 50).map(goal => ({ ...goal, title: goal.title.slice(0, 300) })), signal: controller.signal, instructions: JUDGE_INSTRUCTIONS }),
    new Promise<never>((_, reject) => { remember(setTimeout(() => { controller.abort(); reject(new Error('Goal intent judge timed out')); }, GOAL_JUDGE_TIMEOUT_MS)); })
  ]);
}
async function judgedIntents(raw: string, goals: GoalIntakeContext[], fallback: GoalIntentProposal[], judge: GoalIntentJudge): Promise<GoalIntentProposal[] | undefined> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const output = await raceGoalJudge(raw, goals, judge, controller, timer => { timeout = timer; });
    return proposalsForOutput(raw, goals, fallback, output);
  } catch { return undefined; }
  finally { if (timeout) clearTimeout(timeout); }
}

const recallInquiry = /复述|还记得|记不记得|记得不|记得吗|do you still remember|\brecite\b/i;
const exploreInquiry = /看看[\s\S]{0,40}(?:有什么|哪些)[\s\S]{0,24}(?:可以|能)(?:搬|借鉴|复用|迁移|参考)|有什么可以(?:搬|借鉴|复用|迁移)|see what[\s\S]{0,60}could be ported/i;
const consultInquiry = /商量一下|商量商量|讨论一下|你觉得|你怎么看|要不要先|是否应该|是不是该|你先说说|先确认一下|我先看看你|let's discuss|what do you think/i;

function hasStatedOutcome(text: string): boolean {
  return /完成结果(?:是|为)|验收(?:标准|条件)(?:是|为|[:：])|(?:交付物|结果)(?:是|为|[:：])|\b(?:acceptance criteri(?:a|on)|definition of done|expected (?:outcome|output|deliverable)|deliverables?)\s*(?:is|are|:)/i.test(text);
}
function hasImperativeWork(text: string): boolean {
  const stripped = text.replace(/开发规则|开发规范|开发约定/g, '');
  return /(?:请|帮我|麻烦)[\s\S]{0,16}(?:分析|实现|添加|修复|编写|设计|检查|调查|改成|做完|搬到|迁移到|开发)/.test(stripped)
    || /^(?:请|帮我|麻烦)?\s*(?:分析|实现|添加|修复|编写|设计|检查|调查|改成|做完|搬到|迁移到|开发)/.test(stripped);
}
const deliveryWork = /完成结果(?:是|为)|验收(?:标准|条件)|交付物|(?:修复|修改|改成|实现|添加|开发|编写|部署|迁移|重构|写好|做完|提交|发布)|\b(?:fix|implement|build|deploy|migrate|refactor|acceptance criteri(?:a|on)|deliverables?)\b/i;
const isolatedHandoff = /拆成子任务|拆成并行|并行处理|分别交给|交给(?:规划|实现|验收|评估)|子代理/;
const selfContainedWork = /分析|说明|解释|看看|看下|看一下|帮我看|检查|查看|核对|总结|梳理|对比|模拟面试|出题|评分|改进建议|\b(?:analy[sz]e|explain|inspect|summarize|interview|quiz)\b/i;
const readOnlyLookupWork = /搜索|搜一下|搜下|检索|查询|查一下|查下|查找|找一下|找下|筛选|推荐|盘点|列一下|列出|\b(?:search|lookup|look up|find|filter|list|recommend)\b/i;
const zhReadOnlyInquiry = /(?:哪些(?:正在|还在|目前|当前|需要|有)|(?:怎么(?:搞|弄|做|办|配|配置|设置)|如何(?:搞|弄|做|配|配置|设置))[？?。.!！\s]*$|哪个[^，,。；;\n]{0,16}(?:适合|合适|更好|推荐)[？?。.!！\s]*$)/;
const alwaysSpecialistWork = /调研|深度研究|浏览器|网页操作|电脑操作|桌面操作|\b(?:deep\s+research|computer\s+use|browser\s+(?:automation|task|action|control|session)|(?:use|open|in|via)\s+(?:the\s+)?browser)\b/i;
const enClauseSpecialistVerb = /^(?:research|investigate|researching|investigating)\b/i;
const enSpecialistInfinitive = /\bto\s+(?:research|investigate)\b/i;
const bareStatusNoun = /^(?:部署|开发|修复|实现|更新|发布)?(?:进度|状态)[？?吗么呢\s]*$|^(?:deploy(?:ment)?|build|fix|release)\s+(?:status|progress)[?\s]*$/i;
const zhExternalActionWork = /保存|存到|存成|存为|写入|写进|追加|覆盖|删除|更新|升级|执行|运行|重启|发起|启动|创建|触发|回滚|安装|发送|发到|发给|发进|发在|发往|发邮件|邮件给|发消息|发通知|发私信|私信|发群|发飞书|发钉钉|发企微|推送|通知|提醒|分享|转发|抄送|贴到|贴进|上传|下载|导入|导出|登记|入库|落库|通信|委派|委托|修改|改为|更正|预订|预定|预约|下单|买入|卖出|购买|支付|转账|合并|提交|签收|审批|批准|克隆|拉取|复制|拷贝|移动|重命名|归档|清理|清空|重置|绑定|解绑|授权|撤销|自动跟进|定时|监控/;
const zhHypotheticalHowTo = /(?:如果(?:我)?想(?:要)?|要是想|想让)[^。；;\n]{0,80}?(?:怎么(?:搞|弄|做|办|配|配置|实现|设置)|如何(?:搞|弄|做|配|配置|实现|设置))/g;
const zhCapabilityCheck = /(?:核对|确认|检查|看看|看下|看一下|查一下|查下|了解|问一下|问下|说明|判断)[^，,。；;\n]{0,24}(?:能否|能不能|可不可以|是否(?:可以|能|支持|会)|支不支持|会不会)(?!\s*(?:帮我|替我|请|麻烦))[^，,。；;\n]{0,48}/g;
const zhSupportCheck = /[^，,。；;\n]{0,20}(?:是否支持|支不支持)[^，,。；;\n]{0,36}/g;
const zhParticipialStatus = /(?:正在|已|已经|未|待|可|能)?(?:运行|执行|启动|等待|挂起|阻塞|更新|发布|部署|推送|发送|同步|监控|审批|批准)(?:中|后|前)?的/g;
const zhActionNounCompound = /(?:通知|发送|审批|批准|运行|执行|部署|更新|发布|推送|监控|告警)(?:记录|日志|历史|面板|指标)/g;
const enLyAdjectives = new Set(['weekly', 'daily', 'monthly', 'yearly', 'hourly', 'quarterly', 'early', 'friendly', 'likely', 'unlikely', 'lonely', 'lovely', 'costly', 'deadly', 'ugly', 'silly', 'holy', 'lively', 'timely', 'elderly', 'orderly']);
const enPlainAdverbs = new Set(['please', 'also', 'just', 'still', 'then', 'next', 'finally', 'afterwards', 'furthermore', 'moreover', 'very', 'quite', 'really', 'so', 'too', 'only', 'even', 'now', 'later', 'soon', 'always']);
const enClausePrefix = /^(?:(?:can|could|would|will|should)\s+you|you\s+(?:can|could|should|will|need\s+to|must)|(?:please\s+)?help\s+me|(?:i\s+(?:want|need)\s+you\s+to)|(?:make\s+sure|be\s+sure|remember|don't\s+forget|do\s+not\s+forget)\s+(?:you\s+|to\s+)|(?:go\s+ahead\s+and)|(?:let's|let\s+us))\s+/i;
const enStrictActionVerb = /^(?:save|store|persist|write|append|overwrite|delete|remove|upgrade|edit|modify|run|execute|restart|create|trigger|invoke|rollback|roll\s+back|install|send|notify|remind|forward|upload|download|push|import|export|delegate|monitor|reserve|buy|sell|pay|transfer|merge|approve|reject|cancel|archive|reset|configure|bind|grant|revoke|apply|submit|rename|clone|deploy|publish|draft)\b/i;
const enActionGerund = /^(?:e-?mailing|mailing|sending|notifying|alerting|posting|sharing|saving|storing|persisting|writing|uploading|downloading|exporting|importing|booking|reserving|deploying|publishing|deleting|removing|updating|modifying|executing|restarting|forwarding|reminding|messaging|pinging|merging|approving|rejecting|cancelling|canceling|archiving|scheduling|committing|copying|moving|syncing|triggering|creating|installing|applying|submitting|drafting|commenting|replying)(?:\s+(\S+)|$)/i;
const enGerundNounHead = /^(?:templates?|examples?|samples?|guides?|tips?|limits?|rules?|polic(?:y|ies)|history|histories|logs?|notes?|lists?|settings?|counts?|metrics?|stats?|docs?|articles?|tools?|features?|rates?|fees?|costs?|options?)\b/i;
const enActionInfinitiveOrGerund = /(?:(?<!\b(?:how|guide|steps|tutorial|ways|instructions?)\s)\bto\s+(?:e-?mail|mail|send|notify|alert|post|share|save|store|persist|write|upload|download|export|import|book|reserve|order|buy|sell|pay|transfer|deploy|publish|delete|remove|update|upgrade|edit|modify|change|run|execute|restart|trigger|rollback|roll\s+back|install|forward|remind|message|dm|ping|merge|commit|approve|reject|cancel|archive|schedule|delegate|monitor|apply|submit|draft)\b|\b(?:before|after|while|by)\s+(?:e-?mailing|mailing|sending|notifying|alerting|posting|sharing|saving|uploading|downloading|exporting|importing|booking|reserving|deploying|publishing|deleting|removing|modifying|executing|restarting|forwarding|reminding|messaging|pinging|merging|approving|rejecting|cancelling|canceling|archiving)\b)/i;
const enPlatformTarget = '(?:the\\s+)?(?:slack|teams|discord|feishu|lark|dingtalk|wechat|github|gitlab|jira|linear|notion|confluence|twitter|x\\b|reddit|linkedin|facebook|instagram|weibo|xiaohongshu|e-?mail|mail|channel|group|thread|chat|pr\\b|issue|ticket|board|feed|wall)';
const enDestAction = new RegExp(`^(?:(?:e-?mail|mail|copy|move|sync|commit)\\s+(?!on\\b|of\\b|about\\b|for\\b|from\\b)[\\s\\S]*\\b(?:to\\s+(?!(?:read|learn|study|watch|review|check|see|know|understand|explore|try|use|compare|browse|find|search|filter|list|inspect|analyze|summarize|explain)\\b)|into\\b)|(?:post|share)\\s+(?:(?:on|in|to|into)\\s+${enPlatformTarget}\\b|(?!on\\b|of\\b|about\\b|for\\b|from\\b)[\\s\\S]*\\b(?:to\\s+(?!(?:read|learn|study|watch|review|check|see|know|understand|explore|try|use|compare|browse|find|search|filter|list|inspect|analyze|summarize|explain)\\b)|in\\b|into\\b|with\\b|on\\s+${enPlatformTarget}\\b))|(?:reply|comment)\\s+(?:to|on|in|with)\\b)`, 'i');
const enHomographVerb = /^(?:e-?mail|mail|book|order|post|share|message|dm|ping|alert|update|change|schedule|commit|patch|copy|move|pull|sync|clean|clear|close|start)(?:\s+(\S+)|$)/i;
const enHomographNounHead = /^(?:templates?|examples?|samples?|guides?|playbooks?|runbooks?|history|histories|logs?|notes?|lists?|rules?|settings?|counts?|metrics?|stats?|docs?|pages?|articles?|posts?|books?|of|about|for|from)\b/i;
const enHomographOnTopic = /^on\s+/i;
const enHomographOnPlatform = new RegExp(`^on\\s+${enPlatformTarget}\\b`, 'i');

function splitEnglishClauses(text: string): string[] {
  return text.split(/(?:[,;.\n:—–]+|\s+&\s+|\b(?:and|then|before|after)\b)/i);
}

function stripLeadingEnglishLead(rawClause: string): string {
  let clause = rawClause.trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const words = clause.split(/\s+/);
    let i = 0;
    while (i < words.length) {
      const w = words[i]!.toLowerCase();
      const isAdverb = enPlainAdverbs.has(w) || (/^[a-z]{3,}ly$/.test(w) && !enLyAdjectives.has(w));
      if (!isAdverb) break;
      i += 1;
    }
    const afterAdverbs = words.slice(i).join(' ');
    const afterPrefix = afterAdverbs.replace(enClausePrefix, '').trim();
    if (afterPrefix === clause) break;
    clause = afterPrefix;
  }
  return clause;
}

function clauseStartsWithActionGerund(clause: string): boolean {
  const match = clause.match(enActionGerund);
  if (!match) return false;
  return !match[1] || !enGerundNounHead.test(match[1]);
}

function hasSpecialistWork(text: string): boolean {
  if (alwaysSpecialistWork.test(text) || enSpecialistInfinitive.test(text)) return true;
  return splitEnglishClauses(text).some(raw => enClauseSpecialistVerb.test(stripLeadingEnglishLead(raw)));
}

function englishClauseHasExternalAction(rawClause: string): boolean {
  const clause = stripLeadingEnglishLead(rawClause);
  if (!clause) return false;
  if (enStrictActionVerb.test(clause) || enDestAction.test(clause) || clauseStartsWithActionGerund(clause)) return true;
  const match = clause.match(enHomographVerb);
  if (!match) return false;
  if (!match[1]) return true;
  const rest = clause.slice(match[0].length - match[1].length);
  if (enHomographNounHead.test(match[1])) return false;
  if (enHomographOnTopic.test(rest) && !enHomographOnPlatform.test(rest)) return false;
  return true;
}

function stripZhNonImperativeExternalMentions(text: string): string {
  return text
    .replace(zhHypotheticalHowTo, ' ')
    .replace(zhCapabilityCheck, ' ')
    .replace(zhSupportCheck, ' ')
    .replace(zhParticipialStatus, ' ')
    .replace(zhActionNounCompound, ' ');
}

function hasExternalActionWork(text: string): boolean {
  if (zhExternalActionWork.test(stripZhNonImperativeExternalMentions(text)) || enActionInfinitiveOrGerund.test(text)) return true;
  return splitEnglishClauses(text).some(englishClauseHasExternalAction);
}

function isStatusQueryMessage(text: string): boolean {
  if (!/(进度|进展|做到哪|怎么样了|状态如何|完成了吗|完成了没|跑完了没|还没好|status|progress|how.*going)/i.test(text)) return false;
  if (requestsWork(text)) return false;
  if (bareStatusNoun.test(text)) return true;
  return !hasStatedOutcome(text) && !hasSpecialistWork(text) && !hasExternalActionWork(text);
}

/** Returning an existing deployment result is not a request to deploy again. */
function isHistoricalResultQuery(text: string): boolean {
  const result = text.match(/^(?:根据|基于)(?:已经|之前|此前|已有|现有|先前)[^，,。；;\n]*(?:检查|结果|日志|证据|报告)[，,]\s*((?:返回|告知|告诉我|给出)[\s\S]+)$/)
    ?? text.match(/^(?:based on|from)\s+(?:the\s+)?(?:existing|previous|earlier|already)[^,;\n]+[,;]\s*((?:return|report|tell me|give me)\b[\s\S]+)$/i);
  if (!result?.[1]) return false;
  const request = result[1]
    .replace(/(?:部署|发布|构建)(?:版本|状态|结果|日志|报告)/g, '历史结果')
    .replace(/\b(?:deployment|deployed|build|release)\s+(?:version|status|result|report|log)\b/gi, 'historical result');
  return !deliveryWork.test(request)
    && !hasExternalActionWork(request)
    && !/保存|写入|删除|更新|升级|执行|运行|重启|发起|启动|创建|触发|回滚|安装|发送|重试|\b(?:publish|upgrade|update|save|write|delete|remove|run|execute|restart|start|create|trigger|rollback|roll back|install|send|retry|change)\b/i.test(request);
}

/** Acknowledging a list of project facts has no separate external deliverable. */
function isFactAcknowledgment(text: string): boolean {
  if (deliveryWork.test(text) || /保存|写入|删除|发送|执行|创建|登记/.test(text)) return false;
  const clauses = text.split(/[。；;，,：:\n]/u).map(part => part.trim()).filter(Boolean);
  if (!/^(?:只|仅)(?:需)?回复[“「"]?收到[”」"]?[！!]?$/u.test(clauses.pop() ?? '')) return false;
  // Every clause must be declarative. Preserve action requests even when the reply is constrained.
  return clauses.length > 0 && clauses.every(clause =>
    /^(?:更正|修正)?[\p{L}\d_-]{1,32}项目(?:立项)?$/u.test(clause)
    || /^(?:负责人|预算|期限|地点|代号|名称)(?:(?:为|是|改为|更正为)[\p{L}\d. _-]{1,40}|保持不变)$/u.test(clause));
}

/** Search, filter, recommend, or list work the current Bot can answer in this chat. */
export function isReadOnlyLookupBotWork(text: string): boolean {
  if (!readOnlyLookupWork.test(text)) return false;
  if (hasStatedOutcome(text) || isolatedHandoff.test(text) || deliveryWork.test(text)) return false;
  if (/设计方案|制定[\s\S]{0,12}规划|开发功能/.test(text)) return false;
  if (hasSpecialistWork(text) || hasExternalActionWork(text)) return false;
  return true;
}

/** Analysis, explanation, or inspection the current Bot can finish in this chat. A stated delivery still stays a goal. */
export function isSelfContainedBotWork(text: string): boolean {
  if (isBareMediaPlaceholder(text.trim())) return true;
  if (hasStatedOutcome(text) || isolatedHandoff.test(text)) return false;
  if (isHistoricalResultQuery(text)) return true;
  if (deliveryWork.test(text) || hasSpecialistWork(text) || hasExternalActionWork(text)) return false;
  if (/设计方案|制定[\s\S]{0,12}规划|开发功能/.test(text)) return false;
  return selfContainedWork.test(text) || isReadOnlyLookupBotWork(text) || zhReadOnlyInquiry.test(text);
}
/** Asking, discussing, or checking memory without a stated deliverable. Shared room classification stays unchanged. */
export function isUndirectedInquiry(text: string): boolean {
  if (hasStatedOutcome(text) || hasImperativeWork(text)) return false;
  return recallInquiry.test(text) || exploreInquiry.test(text) || consultInquiry.test(text);
}
export function releaseOpenInquiry(intent: GoalIntentProposal): GoalIntentProposal {
  if (intent.kind === 'query' || intent.kind === 'chat' || intent.kind === 'pause' || intent.kind === 'resume' || intent.kind === 'cancel') return intent;
  return isUndirectedInquiry(intent.text) ? { kind: 'chat', text: intent.text } : intent;
}
/** Bot chat only. A new goal the current Bot can finish itself stays a chat turn. Room intake does not use this. */
export function releaseSelfContainedBotWork(intent: GoalIntentProposal): GoalIntentProposal {
  if (intent.kind !== 'new_goal') return intent;
  return (isFactAcknowledgment(intent.text) || isSelfContainedBotWork(intent.text)) ? { kind: 'chat', text: intent.text } : intent;
}

/** Judge proposals are untrusted. Callers still validate scoped target ownership and goal revision. */
export async function classifyGoalIntents(raw: string, goals: GoalIntakeContext[], judge?: GoalIntentJudge): Promise<GoalIntentProposal[]> {
  const text = visibleTaskText(raw);
  const fallback = fallbackIntents(text, goals);
  if (judgeSkipped(judge, text, fallback)) return fallback;
  const judged = await judgedIntents(text, goals, fallback, judge!);
  return judged ?? fallback;
}
