import { isAbsolute, posix, relative } from 'node:path';
import {
  applyPermissionModeGate,
  contextHasApprovalPolicy,
  filePolicyRequiresPathApproval,
  inspectToolExposure,
  policyRequiresApproval,
  redactToolContent,
  type AgentSpec,
  type ApprovalPolicy,
  type FileApprovalPolicy,
  type PermissionMode,
  type RawAgentRuntime,
  type RunContext,
  type SessionRecord,
  type ToolContract,
  type ToolExecutionResult
} from '@ppeng/agent-core';

export type VoiceToolTier = 'L0_readonly' | 'L1_controlled_edit' | 'L2_approval' | 'L3_delegate';
export type VoicePermissionMode = PermissionMode | 'deny';

export const VOICE_L0_READONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read_file', 'glob_files', 'grep_files', 'workspace_list',
  'memory_get', 'memory_search', 'memory_read', 'history_search', 'history_read',
  'retrieve_tool_result', 'read_artifact_page', 'search_artifact_content',
  'read_chat_attachment', 'search_chat_attachment',
  'tool_search', 'search_skills', 'load_skill',
  'vision_analyze', 'bot_list', 'bot_get', 'bot_team_status', 'bot_task_results',
  'bot_coaching_get', 'task_get', 'task_list',
  'quote_get', 'fundamentals_get', 'news_search'
]);

const CONTROLLED_EDITS = new Set(['write_file', 'edit_file', 'TodoWrite']);
const APPROVAL_TOOLS = new Set([
  'bash', 'bg_run', 'work_evidence', 'goal_dispatch', 'goal_checkpoint', 'wait_for',
  'bot_create', 'bot_update', 'bot_open', 'bot_work_control_set', 'bot_room_create',
  'bot_room_update', 'bot_room_delete', 'bot_room_remove_member', 'bot_room_post', 'lab_settings_update'
]);
const DELEGATE_TOOLS = new Set(['claude_code', 'codex_exec', 'cursor_agent', 'bot_delegate', 'goal_stack']);
const GATEWAY_READS = new Set(['inspect_goals', 'get_task_result']);
const GATEWAY_ACTIONS = new Set(['dispatch_agent_task', 'steer_or_cancel_goal', 'respond_approval']);
const TIER_OVERRIDES = new Map<string, VoiceToolTier>([
  ...[...CONTROLLED_EDITS, ...GATEWAY_ACTIONS].map(name => [name, 'L1_controlled_edit'] as const),
  ...[...APPROVAL_TOOLS].map(name => [name, 'L2_approval'] as const),
  ...[...DELEGATE_TOOLS].map(name => [name, 'L3_delegate'] as const)
]);

const DIRECT_FILE_AND_SEARCH = ['tool_search', 'read_file', 'glob_files', 'grep_files'];
const DIRECT_CONTEXT = [
  'memory_search', 'memory_get', 'history_search', 'history_read', 'read_chat_attachment',
  'search_chat_attachment', 'search_skills', 'load_skill'
];
const DIRECT_OPTIONAL = [
  'memory_read', 'retrieve_tool_result', 'read_artifact_page', 'search_artifact_content',
  'workspace_list', 'vision_analyze', 'task_get', 'task_list', 'bot_list', 'bot_get'
];
const DEFAULT_DIRECT_LIMIT = 20;
const TOTAL_ADVERTISED_LIMIT = 24;
const HOT_PLUG_LIMIT = 4;

type VoiceToolIdentity = Pick<ToolContract, 'name'>
  & Partial<Pick<ToolContract, 'approvalMode' | 'sideEffectLevel' | 'access'>>;
type VoicePolicyTool = VoiceToolIdentity & {
  needsApproval?: boolean | ((context: RunContext, args: Record<string, unknown>) => boolean | Promise<boolean>);
};
export type VoiceApprovalCause =
  | 'path_policy'
  | 'tool_policy'
  | 'conditional_needs_approval'
  | 'always_approval'
  | 'tier_l2'
  | 'permission_mode_ask'
  | 'permission_mode_gate'
  | 'remote_machine';

export interface VoiceToolExecutionDecision {
  decision: 'execute' | 'require_approval' | 'deny';
  tier: VoiceToolTier;
  reason?: string;
  policyMandated?: boolean;
  approvalCauses?: VoiceApprovalCause[];
}

export function classifyVoiceToolTier(tool: VoiceToolIdentity): VoiceToolTier {
  const { name } = tool;
  return TIER_OVERRIDES.get(name)
    ?? (VOICE_L0_READONLY_TOOL_NAMES.has(name) || GATEWAY_READS.has(name) ? 'L0_readonly' : 'L2_approval');
}

export function isVoiceReadOnlyTool(tool: VoicePolicyTool): boolean {
  return classifyVoiceToolTier(tool) === 'L0_readonly'
    && VOICE_L0_READONLY_TOOL_NAMES.has(tool.name)
    && tool.approvalMode !== 'always'
    && tool.needsApproval !== true;
}

function isExplicitApprovalTool(name: string): boolean {
  return APPROVAL_TOOLS.has(name) || /^(?:mcp|bot|lab)_/.test(name);
}

function tierDenial(tool: VoicePolicyTool, tier: VoiceToolTier): string | undefined {
  if (tier === 'L3_delegate') return 'Use the voice action gateway to delegate this work';
  if (tier === 'L2_approval' && !isExplicitApprovalTool(tool.name)) return 'Tool has no voice execution policy';
  return undefined;
}

function voiceModeGate(mode: PermissionMode, tool: VoicePolicyTool) {
  // The tier check supplies plan's read allowlist. Argument-specific approvals still run on execution.
  return applyPermissionModeGate(mode, tool.name, mode === 'plan' ? 'never' : tool.approvalMode ?? 'auto');
}

function permissionDenial(mode: VoicePermissionMode, tool: VoicePolicyTool, tier: VoiceToolTier): string | undefined {
  if (mode === 'deny') return 'Session permission mode denies voice tools';
  if (mode === 'plan' && tier !== 'L0_readonly') return 'Plan mode allows only read-only voice tools';
  const gate = voiceModeGate(mode, tool);
  return gate?.action === 'deny' ? gate.reason : tierDenial(tool, tier);
}

function approvalRequired(policy: ApprovalPolicy | undefined, tool: VoicePolicyTool): boolean {
  return policyRequiresApproval(policy, tool.name)
    || (tool.approvalMode === 'auto' && policy?.defaultRisky === true);
}

function stripWorkspacePrefix(rawPath: string, workspaceRoot?: string): string {
  if (!workspaceRoot || !isAbsolute(rawPath)) return rawPath;
  const rel = relative(workspaceRoot, rawPath);
  return rel.startsWith('..') ? rawPath : rel;
}

export function normalizeApprovalPath(rawPath: string, workspaceRoot?: string): string {
  if (!rawPath) return '';
  const slashed = stripWorkspacePrefix(rawPath, workspaceRoot).replace(/\\/g, '/');
  const normalized = posix.normalize(slashed);
  return normalized === '.' ? '' : normalized.replace(/^\.\//, '');
}

function argPath(args: Record<string, unknown>, context: RunContext): string {
  if (typeof args.path !== 'string') return '';
  return normalizeApprovalPath(args.path, context.workspaceRoot ?? context.repoRoot);
}

function hasToolPolicyApproval(
  policy: FileApprovalPolicy | undefined, tool: VoicePolicyTool, context: RunContext
): boolean {
  return approvalRequired(policy, tool) || approvalRequired(contextHasApprovalPolicy(context), tool);
}

function collectPolicyApprovalCauses(
  policy: FileApprovalPolicy | undefined, tool: VoicePolicyTool, context: RunContext, args: Record<string, unknown>
): VoiceApprovalCause[] {
  const causes: VoiceApprovalCause[] = [];
  if (args.machineId) causes.push('remote_machine');
  if (filePolicyRequiresPathApproval(policy, tool.name, argPath(args, context))) causes.push('path_policy');
  if (hasToolPolicyApproval(policy, tool, context)) causes.push('tool_policy');
  return causes;
}

async function needsConditionalApproval(
  tool: VoicePolicyTool, context: RunContext, args: Record<string, unknown>
): Promise<boolean> {
  if (typeof tool.needsApproval === 'function') return Boolean(await tool.needsApproval(context, args));
  return Boolean(tool.needsApproval);
}

async function collectToolApprovalCauses(
  tool: VoicePolicyTool, context: RunContext, args: Record<string, unknown>, tier: VoiceToolTier
): Promise<VoiceApprovalCause[]> {
  const causes: VoiceApprovalCause[] = [];
  if (await needsConditionalApproval(tool, context, args)) causes.push('conditional_needs_approval');
  if (tool.approvalMode === 'always') causes.push('always_approval');
  if (tier === 'L2_approval') causes.push('tier_l2');
  return causes;
}

function collectModeApprovalCauses(mode: VoicePermissionMode, tool: VoicePolicyTool): VoiceApprovalCause[] {
  if (mode === 'deny') return [];
  const causes: VoiceApprovalCause[] = [];
  if (mode === 'ask') causes.push('permission_mode_ask');
  if (voiceModeGate(mode, tool)?.action === 'require_approval') causes.push('permission_mode_gate');
  return causes;
}

async function collectVoiceApprovalCauses(
  tool: VoicePolicyTool, context: RunContext, policy: FileApprovalPolicy | undefined,
  args: Record<string, unknown>, mode: VoicePermissionMode, tier: VoiceToolTier
): Promise<VoiceApprovalCause[]> {
  return [
    ...collectPolicyApprovalCauses(policy, tool, context, args),
    ...await collectToolApprovalCauses(tool, context, args, tier),
    ...collectModeApprovalCauses(mode, tool)
  ];
}

function buildApprovalDecision(tier: VoiceToolTier, causes: VoiceApprovalCause[]): VoiceToolExecutionDecision {
  const policyMandated = causes.some(cause => cause !== 'permission_mode_ask');
  const reason = policyMandated
    ? `Voice tool requires policy-mandated user approval (${causes.join(', ')})`
    : `Voice tool requires user approval (${causes.join(', ')})`;
  return { decision: 'require_approval', tier, policyMandated, approvalCauses: causes, reason };
}

export async function evaluateVoiceToolExecution(
  tool: VoicePolicyTool,
  context: RunContext,
  policy: FileApprovalPolicy | undefined,
  args: Record<string, unknown>,
  permissionMode: VoicePermissionMode
): Promise<VoiceToolExecutionDecision> {
  const tier = classifyVoiceToolTier(tool);
  const denial = permissionDenial(permissionMode, tool, tier);
  if (denial) return { decision: 'deny', tier, reason: denial };

  try {
    const causes = await collectVoiceApprovalCauses(tool, context, policy, args, permissionMode, tier);
    if (causes.length > 0) return buildApprovalDecision(tier, causes);
  } catch {
    return { decision: 'deny', tier, reason: 'Voice tool approval could not be evaluated' };
  }
  return { decision: 'execute', tier };
}

type VoiceExposureRuntime = Pick<RawAgentRuntime, 'getSession' | 'getPermissionMode' | 'syncConnectorTools' | 'availableTools' | 'store'>;
type ExposureStore = VoiceExposureRuntime['store'];

function voicePermissionMode(runtime: VoiceExposureRuntime, session: SessionRecord): VoicePermissionMode {
  return session.metadata.permissionMode === 'deny' ? 'deny' : runtime.getPermissionMode(session.id);
}

function mirrorsBotAllowlist(value: unknown, allowed: readonly string[]): value is string[] {
  if (!Array.isArray(value)) return false;
  const saved = new Set(value);
  return saved.size === new Set(allowed).size && allowed.every(name => saved.has(name));
}

function isRegisteredCanonicalBotChat(agent: AgentSpec, session: SessionRecord, store: ExposureStore): boolean {
  return session.mode === 'chat' && session.metadata.canonicalBotChat === true
    && store.getBotByCanonicalSessionId(session.id)?.agentId === agent.id;
}

function projectVoiceBotAllowlist(
  agent: AgentSpec, session: SessionRecord, store: ExposureStore, extraNames: readonly string[]
): { agent: AgentSpec; session: SessionRecord; settingsStore: ExposureStore } {
  const allowed = agent.allowedTools;
  if (!allowed?.length || !isRegisteredCanonicalBotChat(agent, session, store)) {
    return { agent, session, settingsStore: store };
  }

  const allowedTools = [...new Set([...allowed, ...DIRECT_FILE_AND_SEARCH, ...DIRECT_CONTEXT, ...extraNames])];
  const voiceAgent = { ...agent, allowedTools };
  // The canonical Bot stores its business allowlist on both records. A distinct session restriction still applies.
  const voiceSession = mirrorsBotAllowlist(session.metadata.allowedTools, allowed)
    ? { ...session, metadata: { ...session.metadata, allowedTools } }
    : session;
  const settingsStore = new Proxy(store, {
    get(target, key) {
      if (key === 'getAgent') return (id: string) => id === agent.id ? voiceAgent : target.getAgent(id);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { agent: voiceAgent, session: voiceSession, settingsStore };
}

function firstToolByName(tools: readonly ToolContract[]): Map<string, ToolContract> {
  const catalog = new Map<string, ToolContract>();
  for (const tool of tools) {
    if (!catalog.has(tool.name)) catalog.set(tool.name, tool);
  }
  return catalog;
}

function voiceCatalog(runtime: VoiceExposureRuntime, sessionId: string, extras: readonly ToolContract[] = []) {
  const session = runtime.getSession(sessionId);
  const agent = session && runtime.store.getAgent(session.agentId);
  if (!session || !agent) return undefined;
  const permissionMode = voicePermissionMode(runtime, session);
  if (permissionMode === 'deny') return undefined;

  runtime.syncConnectorTools();
  const registered = firstToolByName(runtime.availableTools());
  const metaTools = extras.filter(tool => !registered.has(tool.name) && !DELEGATE_TOOLS.has(tool.name));
  const catalog = firstToolByName([...registered.values(), ...metaTools]);
  const extraNames = metaTools.map(tool => tool.name);
  const exposure = inspectToolExposure({
    env: process.env,
    tools: [...catalog.values()],
    ...projectVoiceBotAllowlist(agent, session, runtime.store, extraNames)
  });
  const available = new Set(exposure.items.filter(item => item.state !== 'unavailable').map(item => item.name));
  return {
    tools: new Map([...catalog].filter(([name]) => available.has(name))),
    metaNames: extraNames,
    permissionMode
  };
}

function isInitialCandidate(tool: ToolContract, names: readonly string[], permissionMode: VoicePermissionMode): boolean {
  return (isVoiceReadOnlyTool(tool) || names.includes(tool.name))
    && !permissionDenial(permissionMode, tool, classifyVoiceToolTier(tool));
}

export function selectInitialVoiceTools(
  runtime: RawAgentRuntime,
  sessionId: string,
  options?: { extraMetaTools?: ToolContract[]; maxDirectTools?: number }
): ToolContract[] {
  const catalog = voiceCatalog(runtime, sessionId, options?.extraMetaTools);
  if (!catalog) return [];
  const { tools, metaNames, permissionMode } = catalog;
  const order = new Set([...DIRECT_FILE_AND_SEARCH, ...metaNames, ...DIRECT_CONTEXT, ...DIRECT_OPTIONAL]);
  const configuredLimit = options?.maxDirectTools ?? DEFAULT_DIRECT_LIMIT;
  const limit = Number.isFinite(configuredLimit)
    ? Math.max(0, Math.min(TOTAL_ADVERTISED_LIMIT, Math.floor(configuredLimit)))
    : DEFAULT_DIRECT_LIMIT;
  return [...order].map(name => tools.get(name))
    .filter((tool): tool is ToolContract => tool !== undefined && isInitialCandidate(tool, metaNames, permissionMode))
    .slice(0, limit)
    .map(tool => tool.name === 'tool_search' ? withVoiceSearchFallback(tool, runtime, sessionId) : tool);
}

function searchableVoiceTool(tool: ToolContract, permissionMode: VoicePermissionMode): boolean {
  if (GATEWAY_READS.has(tool.name) || GATEWAY_ACTIONS.has(tool.name)) return false;
  if (!isVoiceReadOnlyTool(tool)) return false;
  return !permissionDenial(permissionMode, tool, classifyVoiceToolTier(tool));
}

type SearchHit = Record<string, unknown>;

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asSearchHit(value: unknown): SearchHit | undefined {
  return typeof value === 'string' ? { name: value } : objectValue(value);
}

function isNonExecutableHit(hit: SearchHit | undefined): boolean {
  return hit?.source === 'capability' || hit?.state === 'load_failed';
}

function searchHitName(value: unknown): string | undefined {
  const hit = asSearchHit(value);
  if (isNonExecutableHit(hit)) return undefined;
  return typeof hit?.name === 'string' ? hit.name : undefined;
}

function structuredSearchNames(value: unknown): string[] {
  const response = objectValue(value);
  if (response?.error) return [];
  const hits = Array.isArray(value) ? value : arrayValue(response?.hits);
  const failed = new Set(arrayValue(response?.failures).map(item => asSearchHit(item)?.name));
  const unverified = new Set(hits.map(asSearchHit).filter(isNonExecutableHit).map(hit => hit?.name));
  const loaded = arrayValue(response?.loaded).filter(name => !unverified.has(name));
  return [...arrayValue(response?.voiceHits), ...hits, ...loaded]
    .map(searchHitName)
    .filter((name): name is string => name !== undefined && !failed.has(name));
}

function namesFromSearch(raw: string): string[] {
  const content = raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1');
  try {
    return structuredSearchNames(JSON.parse(content));
  } catch {
    // Only interpret a tool name in a complete line or before a result description.
    const entry = /^\s*(?:(?:[-*•]|\d+[.)])\s+)?(\x60)?([A-Za-z_][\w.-]*)\1(?:\s*[:：|].*|\s+[-–—]\s+.*)?\s*$/;
    return content.split(/\r?\n/).flatMap(line => {
      const match = entry.exec(line);
      return match ? [match[2]!] : [];
    });
  }
}

export function resolveHotPluggableToolsFromSearch(
  runtime: RawAgentRuntime,
  sessionId: string,
  rawSearchResult: string,
  alreadyAdvertised: ReadonlySet<string>
): ToolContract[] {
  const limit = Math.min(HOT_PLUG_LIMIT, TOTAL_ADVERTISED_LIMIT - alreadyAdvertised.size);
  if (limit <= 0) return [];
  const matches = new Set(namesFromSearch(rawSearchResult));
  if (!matches.size) return [];
  const catalog = voiceCatalog(runtime, sessionId);
  if (!catalog) return [];
  return [...matches].flatMap(name => {
    const tool = catalog.tools.get(name);
    return tool && !alreadyAdvertised.has(name) && searchableVoiceTool(tool, catalog.permissionMode) ? [tool] : [];
  }).slice(0, limit);
}

function legacyVoiceSearchHits(runtime: VoiceExposureRuntime, sessionId: string, args: Record<string, unknown>, response: SearchHit) {
  const query = typeof args.query === 'string' ? args.query.toLowerCase().trim().replace(/^\+/, '') : '';
  if (!query) return [];
  const catalog = voiceCatalog(runtime, sessionId);
  if (!catalog) return [];
  const existing = new Set(structuredSearchNames(response));
  const tokens = query.split(/\s+/);
  // Legacy search only sees text-side deferred tools. Include authorized tier-one matches
  // that may still be cold in a voice call, without changing text-side disclosure state.
  return [...catalog.tools.values()]
    .filter(tool => searchableVoiceTool(tool, catalog.permissionMode) && !existing.has(tool.name)
      && tokens.every(token => `${tool.name} ${tool.description}`.toLowerCase().includes(token)))
    .sort((a, b) => Number(b.name.toLowerCase() === query) - Number(a.name.toLowerCase() === query))
    .slice(0, HOT_PLUG_LIMIT)
    .map(({ name, description }) => ({ source: 'local_tool', name, description }));
}

function withVoiceSearchFallback(tool: ToolContract, runtime: VoiceExposureRuntime, sessionId: string): ToolContract {
  return {
    ...tool,
    async execute(context, args) {
      const result = await tool.execute(context, args);
      if (!result.ok) return result;
      let response: SearchHit | undefined;
      try {
        response = objectValue(JSON.parse(result.content));
      } catch {
        return result;
      }
      if (response?.strategy !== 'legacy') return result;
      const voiceHits = legacyVoiceSearchHits(runtime, sessionId, args, response);
      if (!voiceHits.length) return result;
      return { ...result, content: JSON.stringify({ voiceHits, ...response, status: 'matched' }) };
    }
  };
}

const HIDDEN_SECRET = '（已隐藏敏感信息）';
const COMPLETE_OUTPUT_HINT = '完整内容已写入对话卡片';
const MODEL_OUTPUT_LIMIT = 1200;
const SUMMARY_LIMIT = 160;

function redactVoiceContent(content: string): string {
  return content
    .replace(/(?:\bBearer[ \t]+)?\[REDACTED:[^\]\r\n]*\]/gi, HIDDEN_SECRET)
    .replace(/\bBearer[ \t]+[\w.~+/=:-]+/gi, HIDDEN_SECRET)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]+/gi, HIDDEN_SECRET)
    .replace(/(\b(?:password|passwd|pwd)\b["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;'"<>}\]]+)/gi,
      (_match, label: string, value: string) => {
        const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
        return `${label}${quote}${HIDDEN_SECRET}${quote}`;
      });
}

function skillFrontMatter(content: string) {
  const metadata = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  return {
    body: metadata ? content.slice(metadata[0].length) : content,
    title: metadata?.[1]?.match(/^name:[ \t]*(.+)$/m)?.[1]?.trim(),
    omitted: Boolean(metadata)
  };
}

function closesSkillFence(marker: RegExpExecArray | null, fence: string): boolean {
  return marker?.[1]?.startsWith(fence) === true && !marker[2]?.trim();
}

function proseOutsideFences(body: string): { lines: string[]; omitted: boolean } {
  const lines: string[] = [];
  let fence: string | undefined;
  let omitted = false;
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      fence = closesSkillFence(marker, fence) ? undefined : fence;
    } else if (marker?.[1]) {
      fence = marker[1];
      omitted = true;
    } else {
      lines.push(line.trim());
    }
  }
  return { lines: lines.filter(Boolean), omitted };
}

function compactSkillOutput(content: string): { text: string; omitted: boolean } {
  const metadata = skillFrontMatter(content);
  const { lines, omitted } = proseOutsideFences(metadata.body);
  if (metadata.title && !lines.some(line => /^#\s/.test(line))) lines.unshift(metadata.title);
  const prose = lines.join('\n');
  const highlights = skillHighlights(lines, prose.length);
  return highlights ? { text: highlights, omitted: true } : { text: prose, omitted: omitted || metadata.omitted };
}

function skillHighlights(lines: string[], proseLength: number): string | undefined {
  if (proseLength <= MODEL_OUTPUT_LIMIT) return undefined;
  const bullet = /^(?:[-+*]|\d+[.)])\s+/;
  if (!lines.some(line => bullet.test(line))) return undefined;
  return lines.filter((line, index) => index === 0 || /^#{1,6}\s/.test(line) || bullet.test(line)).join('\n');
}

function redactVoiceJson(value: unknown): unknown {
  if (typeof value === 'string') return redactVoiceContent(value);
  if (Array.isArray(value)) return value.map(redactVoiceJson);
  const record = objectValue(value);
  if (!record) return value;
  return Object.fromEntries(Object.entries(record).map(([key, nested]) => [
    redactVoiceContent(key),
    /^(?:password|passwd|pwd)$/i.test(key) ? HIDDEN_SECRET : redactVoiceJson(nested)
  ]));
}

function compactVoiceText(content: string): string {
  if (!/^(?:\{|\[)/.test(content)) return redactVoiceContent(content);
  try {
    return JSON.stringify(redactVoiceJson(JSON.parse(content)));
  } catch {
    return redactVoiceContent(content);
  }
}

function clipText(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

function formatModelOutput(text: string, ok: boolean, omitted: boolean): { modelOutput: string; truncated: boolean } {
  const full = ok ? text : JSON.stringify({ error: text });
  if (!omitted && full.length <= MODEL_OUTPUT_LIMIT) return { modelOutput: full, truncated: false };
  const suffix = `\n${COMPLETE_OUTPUT_HINT}`;
  const preview = clipText(ok ? text : `Error: ${text}`, MODEL_OUTPUT_LIMIT - suffix.length);
  return { modelOutput: `${preview}${suffix}`.trimStart(), truncated: true };
}

function summarizeVoiceOutput(text: string, ok: boolean): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (!oneLine) return ok ? '已完成' : '工具执行失败';
  return oneLine.length > SUMMARY_LIMIT ? `${clipText(oneLine, SUMMARY_LIMIT - 1)}…` : oneLine;
}

export function formatVoiceToolOutput(
  toolName: string,
  result: ToolExecutionResult,
  env?: NodeJS.ProcessEnv
): { modelOutput: string; chatContent: string; summary: string; truncated: boolean } {
  const chatContent = redactToolContent(result.content, env);
  const content = chatContent.trim();
  const skill = result.ok && toolName === 'load_skill' ? compactSkillOutput(redactVoiceContent(content)) : undefined;
  const text = skill?.text ?? compactVoiceText(content);
  return {
    ...formatModelOutput(text, result.ok, Boolean(skill?.omitted)),
    chatContent,
    summary: summarizeVoiceOutput(text, result.ok)
  };
}

const CHINESE_FILLERS = new Set([
  '请稍等', '请稍等一下', '请稍等片刻', '稍等', '稍等一下', '稍等片刻',
  '等我一下', '让我查一下', '我查一下', '我帮你查一下', '我帮您查一下',
  '好的请稍等', '好的请稍等一下', '好的稍等一下', '好的我查一下',
  '好的我帮你查一下', '好的我帮您查一下', '请稍等我帮你查一下', '请稍等我帮您查一下',
  '让我看一下', '我看一下', '我确认一下', '我帮您确认一下', '我帮你确认一下'
]);
const ENGLISH_FILLERS = new Set([
  'one moment', 'one moment please', 'just a moment', 'just a moment please',
  'please wait', 'hold on', 'please hold on', 'give me a moment', 'let me check', 'let me take a look',
  'one moment let me check', 'just a moment let me check', 'give me a moment let me check',
  'okay let me check', 'ok let me check', 'sure let me check'
]);

export function isPureFillerTranscript(text: string): boolean {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim();
  return ENGLISH_FILLERS.has(normalized) || CHINESE_FILLERS.has(normalized.replaceAll(' ', ''));
}
