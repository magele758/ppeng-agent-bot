import type { TaskMode } from '../runtime/run-profile.js';
import { botConversationRequest } from './conversation-reply.js';
import { classifyGoalMessage, isReadOnlyLookupBotWork } from './goals/intake.js';
import { strictOutputFormat } from './strict-output.js';

export const SUPERVISOR_ACK_KEY_PREFIX = 'supervisor-ack:';

export type WorkClass = 'chat' | 'exact' | 'fast_lookup' | 'heavy';
export type PrefaceKind = 'none' | 'ack';

export interface SupervisorPlan {
  workClass: WorkClass;
  preface: PrefaceKind;
  lane: 'inline' | 'background-goal';
  ackText?: string;
}

const EXACT_BOT_REQUESTS = new Set(['receipt', 'format-receipt']);
const LOOKUP_BOT_REQUESTS = new Set(['history', 'peer-history', 'prepare-history']);
const SLOW_TOOLS = new Set([
  'web_fetch', 'web_search', 'bash', 'bot_delegate', 'goal_dispatch', 'goal_stack',
  'spawn_subagent', 'grep_files', 'glob_files', 'read_file', 'vision_analyze',
  'history_search', 'history_read'
]);
const SLOW_TOOL_PREFIXES = [
  'hotspot_', 'website_', 'kb_', 'signalflow_', 'table_', 'mcp_',
  'browser_', 'lcu_', 'app_', 'tailscale_', 'goal_'
];
const SILENT_TOOLS = new Set([
  'TodoWrite', 'load_skill', 'tool_search', 'load_capability_tool', 'goal_checkpoint',
  'spill_tool_result', 'retrieve_tool_result'
]);
const WEB_ACK_TOOLS = new Set(['web_fetch', 'web_search']);
const COORD_ACK_TOOLS = new Set(['goal_stack', 'goal_dispatch', 'bot_delegate', 'spawn_subagent']);
const DATA_ACK_PREFIXES = ['hotspot_', 'website_', 'kb_', 'signalflow_', 'table_', 'mcp_'];
const WEB_ACK = {
  cn: '好的，我先联网查一下，马上告诉你。',
  en: 'On it — checking the web now and will reply right away.'
};
const COORD_ACK = {
  cn: '收到，我先查看并安排子任务，马上同步进展。',
  en: 'Got it — checking and coordinating the sub-task now.'
};
const DATA_ACK = {
  cn: '好的，我先去查下数据，马上给你结果。',
  en: 'Let me query the data and get right back to you.'
};
const DEFAULT_ACK = {
  cn: '好的，我先查一下，马上回复你。',
  en: 'On it — checking that now and will get right back to you.'
};

export function supervisorAckKey(userMessageId: string): string {
  return `${SUPERVISOR_ACK_KEY_PREFIX}${userMessageId}`;
}

export function isSupervisorAckMessage(message: { key?: string } | null | undefined): boolean {
  return typeof message?.key === 'string' && message.key.startsWith(SUPERVISOR_ACK_KEY_PREFIX);
}

export function supervisorModelView<T extends { key?: string }>(messages: readonly T[]): readonly T[] {
  if (!messages.some((message) => isSupervisorAckMessage(message))) return messages;
  return messages.filter((message) => !isSupervisorAckMessage(message));
}

function silentHousekeepingTool(toolName: string): boolean {
  return SILENT_TOOLS.has(toolName) || toolName.startsWith('memory_');
}

function slowToolPrefix(toolName: string): boolean {
  return SLOW_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

export function isSlowUserFacingTool(toolName: string): boolean {
  if (!toolName || silentHousekeepingTool(toolName)) return false;
  return SLOW_TOOLS.has(toolName) || slowToolPrefix(toolName);
}

function ackLocale(userText: string): 'cn' | 'en' {
  return /[\u4e00-\u9fff]/.test(userText) ? 'cn' : 'en';
}

function webOrBrowserTool(toolName: string): boolean {
  return WEB_ACK_TOOLS.has(toolName) || toolName.startsWith('browser_');
}

function coordinationTool(toolName: string): boolean {
  return COORD_ACK_TOOLS.has(toolName) || toolName.startsWith('goal_');
}

function dataTool(toolName: string): boolean {
  return DATA_ACK_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

function ackCopy(toolName: string): { cn: string; en: string } {
  if (webOrBrowserTool(toolName)) return WEB_ACK;
  if (coordinationTool(toolName)) return COORD_ACK;
  if (dataTool(toolName)) return DATA_ACK;
  return DEFAULT_ACK;
}

export function preToolAckForToolCall(toolName: string, userText: string): string {
  return ackCopy(toolName)[ackLocale(userText)];
}

function conversationWorkClass(userText: string): WorkClass | undefined {
  const request = botConversationRequest(userText);
  if (request && EXACT_BOT_REQUESTS.has(request)) return 'exact';
  if (request && LOOKUP_BOT_REQUESTS.has(request)) return 'fast_lookup';
  return undefined;
}

function exactSupervisorWork(userText: string, canonical: boolean): boolean {
  return !canonical || Boolean(strictOutputFormat(userText)) || conversationWorkClass(userText) === 'exact';
}

function lookupSupervisorWork(userText: string): boolean {
  return isReadOnlyLookupBotWork(userText) || conversationWorkClass(userText) === 'fast_lookup';
}

export function classifySupervisorWork(userText: string, canonical: boolean): WorkClass {
  if (exactSupervisorWork(userText, canonical)) return 'exact';
  if (lookupSupervisorWork(userText)) return 'fast_lookup';
  if (classifyGoalMessage(userText).kind === 'chat') return 'chat';
  return 'heavy';
}

function supervisorPreface(workClass: WorkClass): PrefaceKind {
  return workClass === 'fast_lookup' || workClass === 'heavy' ? 'ack' : 'none';
}

function supervisorLane(workClass: WorkClass): SupervisorPlan['lane'] {
  return workClass === 'heavy' ? 'background-goal' : 'inline';
}

function supervisorPlanAck(workClass: WorkClass, userText: string): string | undefined {
  if (workClass !== 'fast_lookup' && workClass !== 'heavy') return undefined;
  return preToolAckForToolCall(workClass === 'heavy' ? 'goal_stack' : 'web_search', userText);
}

export function planSupervisorTurn(input: {
  canonical: boolean;
  userText: string;
  workClass?: WorkClass;
  desiredTaskMode?: TaskMode;
}): SupervisorPlan {
  const workClass = input.workClass ?? classifySupervisorWork(input.userText, input.canonical);
  const ackText = supervisorPlanAck(workClass, input.userText);
  return {
    workClass,
    preface: supervisorPreface(workClass),
    lane: supervisorLane(workClass),
    ...(ackText ? { ackText } : {})
  };
}
