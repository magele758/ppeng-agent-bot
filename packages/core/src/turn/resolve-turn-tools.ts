import type {SqliteStateStore} from '../storage.js';
import { filterUserVaultTools } from '../secrets/user-vault-settings.js';
import { runtimeCapabilityCheck } from '../config/runtime-capabilities.js';
import { currentGoalExecution } from '../bots/goals/current-execution.js';
import { GOAL_STACK_TOOL_NAME } from '../bots/goals/stack-tool.js';
import { filterFactoryTools } from '../factory/tool-policy.js';
import { filterRoomTools } from '../rooms/tool-policy.js';
import { ROOM_RETRIEVAL_TOOL_NAMES } from '../rooms/room-retrieval-tools.js';
/**
 * Per-turn tool allowlist: external-AI gate, agent/session whitelist, optional groups.
 */

import { envBool } from '../env.js';
import {
  assertToolsetInvariant,
  promptCacheStrictFromEnv
} from '../session/prompt-cache.js';
import {
  filterToolsByOptionalGroups,
  loadOptionalToolGroupsFromEnv,
  mergeEnabledOptionalToolGroups,
  optionalToolGroupsFeatureEnabled,
  parseDefaultEnabledOptionalGroups
} from '../tools/optional-tool-groups.js';
import type { AgentSpec, SessionRecord, ToolContract } from '../types.js';
import {
  applyRunProfileToTools,
  runProfileFromSession,
  sealTaskRunModePatch
} from '../runtime/run-profile.js';
import { sealWorkspaceBindingPatch, workspaceBindingFromMetadata } from '../workspace/index.js';
import {
  resolveWebSearchTemplate,
  type WebSettingsReadStore
} from '../tools/web-settings.js';
import { readToolExposure, toolGroup, toolsExposedForSkillTurn } from '../tools/tool-exposure.js';
import { readDisclosedToolNames, splitDeferredTools } from '../tools/deferred-disclosure.js';
import { DYN_META_TOOL_NAMES, SEARCH_DYN_TOOLS_NAME } from '../dyn-tools/types.js';
import { readDynToolSettings } from '../dyn-tools/settings.js';
import { tryCreateDynToolStore } from '../dyn-tools/store.js';
import { isPtcSession } from '@ppeng/agent-loop/ptc';
import { readSkillProposalSettings } from '../skill-proposals/settings.js';
import { APP_CONTROL_TOOL_NAMES, readAppControlSettings } from '../app-control/settings.js';
import { SKILL_PROPOSE_TOOL_NAME } from '../skill-proposals/tool.js';
import { stripSubagentDeniedTools } from '../runtime/subagent-policy.js';
import { ASK_BOT_HELP_TOOL } from '../runtime/subagent-help.js';
import {
  isCanonicalBotChatSession,
  MESSAGE_AGENT_TOOL_NAME
} from '../tools/message-agent.js';
import {
  isBotOwnedCodingSession,
  isExternalAiAllowedForSession
} from '../tools/external-ai-settings.js';
import { installedExternalAiToolNames } from '../tools/external-ai-tools.js';

function searchDynToolsNeeded(
  settingsStore: WebSettingsReadStore | undefined,
  sessionId: string,
  settings: ReturnType<typeof readDynToolSettings>
): boolean {
  if (!settings.enabled || !settingsStore) return false;
  const dyn = tryCreateDynToolStore(settingsStore as Parameters<typeof tryCreateDynToolStore>[0]);
  if (!dyn) return false;
  return dyn.listActive(sessionId).length > settings.hydrateTopK;
}

/**
 * Agent and session allowlists. A non-empty list is exclusive, so it also has to gate
 * tools that are not in the static catalog (MCP expansions, PTC dynamic tools).
 */
/** Restricted personas without bash still need to read and search files sent in this chat. */
export const CHAT_ATTACHMENT_TOOL_NAMES = ['read_chat_attachment', 'search_chat_attachment'] as const;

function hasSentAttachments(store: unknown, sessionId: string): boolean {
  const list = (store as { listSentAttachments?(id: string): unknown[] } | undefined)?.listSentAttachments;
  return typeof list === 'function' && list.call(store, sessionId).length > 0;
}

function allowlistsFor(agent: AgentSpec, session: SessionRecord, store?: unknown): ReadonlySet<string>[] {
  const lists: ReadonlySet<string>[] = [];
  const attachmentTools = hasSentAttachments(store, session.id) ? [...CHAT_ATTACHMENT_TOOL_NAMES] : [];
  if (agent.allowedTools && agent.allowedTools.length > 0) {
    lists.push(new Set([...agent.allowedTools, ...attachmentTools]));
  }
  const metaAllowed = session.metadata?.allowedTools;
  if (Array.isArray(metaAllowed) && metaAllowed.length > 0) {
    const names = metaAllowed.map((n) => String(n));
    if (isRoomMemberSession(session)) {
      for (const name of ROOM_RETRIEVAL_TOOL_NAMES) {
        if (!names.includes(name)) names.push(name);
      }
    }
    for (const name of attachmentTools) if (!names.includes(name)) names.push(name);
    lists.push(new Set(names));
  }
  return lists;
}

function applyAllowlists<T extends { name: string }>(
  tools: readonly T[],
  lists: readonly ReadonlySet<string>[]
): T[] {
  return tools.filter((t) => lists.every((allow) => allow.has(t.name)));
}

/** Canonical Bot policies are live; child agents retain their creation snapshot. */
function currentToolPolicyAgent(
  agent: AgentSpec,
  session: SessionRecord,
  store?: WebSettingsReadStore & { getAgent?(id: string): AgentSpec | undefined }
): AgentSpec {
  if (!isCanonicalBotChatSession(session)) return agent;
  const current = store?.getAgent?.(session.agentId);
  return current ? { ...agent, allowedTools: current.allowedTools } : agent;
}

export function authorizeToolsForSession(input: {
  env: NodeJS.ProcessEnv;
  tools: ToolContract<any>[];
  agent: AgentSpec;
  session: SessionRecord;
  settingsStore?: WebSettingsReadStore;
}, reasons?: Map<string,string>): { allowExternalAiTools: boolean; tools: ToolContract<any>[] } {
  let last=input.tools;
  const checkpoint=(next: ToolContract<any>[],reason:string)=>{const kept=new Set(next.map(t=>t.name));for(const t of last)if(!kept.has(t.name)&&!reasons?.has(t.name))reasons?.set(t.name,reason);last=next;};
  const allowExternalAiTools = isExternalAiAllowedForSession(input.settingsStore, input.env, input.session);
  const enabled = runtimeCapabilityCheck(input.settingsStore, input.env);
  const availableTools = input.tools.filter(tool => enabled('tools', tool.name));
  const externallyGated = allowExternalAiTools
    ? availableTools
    : availableTools.filter((t) => !t.isExternal);
  checkpoint(externallyGated,'disabled');
  let tools = applyAllowlists(externallyGated, allowlistsFor(currentToolPolicyAgent(input.agent, input.session, input.settingsStore), input.session, input.settingsStore));
  checkpoint(tools,'not_allowed');
  if ((input.settingsStore?.getDaemonControl?.('computer_use_settings') as { enabled?: boolean } | undefined)?.enabled !== true) {
    tools = tools.filter(tool => !tool.name.startsWith('lcu_'));
  }
  if (!readAppControlSettings(input.settingsStore).enabled) {
    const hidden = new Set<string>(APP_CONTROL_TOOL_NAMES);
    tools = tools.filter((tool) => !hidden.has(tool.name));
  }

  const browser = input.settingsStore?.getDaemonControl?.('browser_settings') as {enabled?: boolean} | undefined;
  if (!(browser ? browser.enabled === true : envBool(input.env,'RAW_AGENT_BROWSER_TOOLS',false))) {
    tools=tools.filter(tool=>toolGroup(tool.name).id!=='browser');
  }
  const discovery = input.settingsStore?.getDaemonControl?.('discovery_settings') as {enabled?: boolean; tailscaleEnabled?:boolean} | undefined;
  const tailscaleOn=discovery ? discovery.enabled===true && discovery.tailscaleEnabled===true : envBool(input.env,'RAW_AGENT_DISCOVERY',true)&&envBool(input.env,'RAW_AGENT_TAILSCALE_DISCOVERY',false);
  if(!tailscaleOn)tools=tools.filter(tool=>!tool.name.startsWith('tailscale_'));
  tools=filterUserVaultTools(tools,input.settingsStore);
  const routine=input.settingsStore?.getDaemonControl?.('routine.settings') as {dialogToolsEnabled?:boolean}|undefined;
  if(routine?.dialogToolsEnabled===false)tools=tools.filter(tool=>!tool.name.startsWith('cron_'));
  checkpoint(tools,'disabled');
  const assembled = tools;

  const hasExplicitOptionalToolSelection =
    input.session.metadata &&
    Object.prototype.hasOwnProperty.call(input.session.metadata, 'enabledOptionalToolGroups');
  const defaultOptionalGroups = parseDefaultEnabledOptionalGroups(input.env);
  if (
    optionalToolGroupsFeatureEnabled(input.env) &&
    (hasExplicitOptionalToolSelection || defaultOptionalGroups.length > 0)
  ) {
    const groups = loadOptionalToolGroupsFromEnv(input.env);
    const clientEnabled = hasExplicitOptionalToolSelection
      ? input.session.metadata?.enabledOptionalToolGroups
      : [];
    const enabled = mergeEnabledOptionalToolGroups(defaultOptionalGroups, clientEnabled);
    if (isCanonicalBotChatSession(input.session) && routine?.dialogToolsEnabled !== false && !enabled.includes('cron')) enabled.push('cron');
    tools = filterToolsByOptionalGroups(tools, enabled, groups).tools;
  }

  checkpoint(tools,'disabled');
  const profile = runProfileFromSession(input.session);
  tools = applyRunProfileToTools(tools, profile, assembled);
  checkpoint(tools,'mode');
  if (!resolveWebSearchTemplate(input.settingsStore, input.env)) {
    tools = tools.filter((t) => t.name !== 'web_search');
  }

  checkpoint(tools,'not_configured');
  tools = applyDynamicToolSettings(input, tools, assembled);
  if (!readSkillProposalSettings(input.settingsStore).enabled) {
    tools = tools.filter((t) => t.name !== SKILL_PROPOSE_TOOL_NAME);
  }
  checkpoint(tools,'disabled');
  if (!isCanonicalBotChatSession(input.session) && !isRoomMemberSession(input.session)) {
    tools = tools.filter((t) => t.name !== MESSAGE_AGENT_TOOL_NAME);
  }
  tools = withSubagentHelp(input.session, tools, input.tools);
  if (!isRoomMemberSession(input.session)) {
    const roomOnly = new Set<string>(ROOM_RETRIEVAL_TOOL_NAMES);
    tools = tools.filter((tool) => !roomOnly.has(tool.name));
  }
  checkpoint(tools,'mode');
  const finalTools=filterGoalStackTool(input.session,filterWaitTools(input.session,filterFactoryTools(input.session, filterRoomTools(input.session, stripSubagentDeniedTools(input.session, tools)), input.settingsStore),input.settingsStore));
  checkpoint(finalTools,'policy');
  const visible = toolsExposedForSkillTurn(input.session, finalTools);
  checkpoint(visible, 'skill_manifest');
  return {allowExternalAiTools,tools:visible};
}

function goalEntryTools(session: SessionRecord, store?: WebSettingsReadStore): Set<string> {
  if(!currentGoalExecution(session,store))return new Set();
  return new Set(['goal_dispatch', 'goal_checkpoint', 'wait_for']);
}

function executionEntryTools(session:SessionRecord,store?:WebSettingsReadStore):Set<string>{
 const entries=goalEntryTools(session,store);
 const db=(store as Partial<SqliteStateStore>|undefined)?.db;
 if(!db||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_routine_runs'").get())return entries;
 const runs=db.prepare("SELECT id FROM bot_routine_runs WHERE status='running' AND json_extract(payload,'$.sessionId')=? LIMIT 2").all(session.id);
 if(runs.length===1)entries.add('wait_for');
 return entries;
}
/** Only the canonical Bot chat commands its own task stack; goal workers and subagents never see siblings. */
function isStackCommander(session: SessionRecord): boolean {
  if (!isCanonicalBotChatSession(session)) return false;
  return !session.metadata.botGoalWorker && !session.metadata.botWorkTaskId;
}
function filterGoalStackTool<T extends { name: string }>(session: SessionRecord, tools: T[]): T[] {
  if (isStackCommander(session)) return tools;
  return tools.filter(tool => tool.name !== GOAL_STACK_TOOL_NAME);
}
function filterWaitTools(session:SessionRecord,tools:ToolContract<any>[],store?:WebSettingsReadStore):ToolContract<any>[] {
 if(executionEntryTools(session,store).has('wait_for'))return tools;
 return tools.filter(tool=>tool.name!=='wait_for');
}

function partitionDeferred(
  agent: AgentSpec,
  session: SessionRecord,
  tools: readonly ToolContract<any>[],
  settingsStore?: WebSettingsReadStore,
  env: NodeJS.ProcessEnv = process.env
) {
  const settings=readToolExposure(settingsStore);
  if(settings.mode==='full') return {visible:tools.filter(t=>!['tool_search','load_capability_tool'].includes(t.name)),hidden:[]};
  const entries=executionEntryTools(session,settingsStore);
  if (isCanonicalBotChatSession(session)) {
    entries.add('bot_delegate');
    entries.add(GOAL_STACK_TOOL_NAME);
    entries.add('cron_create');
    entries.add('cron_list');
  }
  if (isBotOwnedCodingSession(session) && isExternalAiAllowedForSession(settingsStore, env, session)) {
    for (const toolName of installedExternalAiToolNames(env)) {
      entries.add(toolName);
    }
  }
  const pinned=new Set(Object.hasOwn(settings.pinnedGroups,agent.id) ? settings.pinnedGroups[agent.id] : []);
  return splitDeferredTools({
    tools: tools.map(tool => toolGroup(tool.name).tier > 1 && !entries.has(tool.name) && !pinned.has(toolGroup(tool.name).id) ? {...tool,disclosure:'on_demand'} : {...tool,disclosure:undefined}),
    disclosedNames: readDisclosedToolNames(session.metadata)
  });
}

export function filterToolsForSession(input: {
  env: NodeJS.ProcessEnv;
  tools: ToolContract<any>[];
  agent: AgentSpec;
  session: SessionRecord;
  settingsStore?: WebSettingsReadStore;
}): { allowExternalAiTools: boolean; tools: ToolContract<any>[] } {
  const authorized = authorizeToolsForSession(input);
  return {
    allowExternalAiTools: authorized.allowExternalAiTools,
    tools: partitionDeferred(input.agent, input.session, authorized.tools, input.settingsStore, input.env).visible
  };
}

/** On-demand tools that passed authorization and are withheld from this turn. */
export function hiddenDeferredToolsForSession(input: {
  env: NodeJS.ProcessEnv;
  tools: ToolContract<any>[];
  agent: AgentSpec;
  session: SessionRecord;
  settingsStore?: WebSettingsReadStore;
}): ToolContract<any>[] {
  const authorized = authorizeToolsForSession(input);
  return partitionDeferred(input.agent, input.session, authorized.tools, input.settingsStore, input.env).hidden;
}

/** A Room member turn is the only non-canonical session allowed to call message_agent. */
function isRoomMemberSession(session: { metadata?: Record<string, unknown> | null }): boolean {
  return typeof session.metadata?.roomId === 'string' && session.metadata.roomId.trim().length > 0;
}

function withSubagentHelp<T extends { name: string }>(
  session: { mode?: string },
  tools: T[],
  catalog: readonly T[]
): T[] {
  if (session.mode === 'subagent') {
    if (tools.some((tool) => tool.name === ASK_BOT_HELP_TOOL)) return tools;
    const tool = catalog.find((item) => item.name === ASK_BOT_HELP_TOOL);
    return tool ? [...tools, tool] : tools;
  }
  return tools.filter((tool) => tool.name !== ASK_BOT_HELP_TOOL);
}

export function resolveTurnTools(input: {
  env: NodeJS.ProcessEnv;
  tools: ToolContract<any>[];
  agent: AgentSpec;
  session: SessionRecord;
  sessionId: string;
  systemPromptChars: number;
  settingsStore?: WebSettingsReadStore;
  /** Harvested ptc_cell tools for this turn (already materialized). */
  dynTools?: ToolContract<any>[];
}): {
  allowExternalAiTools: boolean;
  turnTools: ToolContract<any>[];
  turnShape: { systemPromptChars: number; toolCount: number };
  metadataPatch: Record<string, unknown>;
  drifted: boolean;
  fingerprint?: string;
  promptCacheKey: string;
} {
  const filtered = filterToolsForSession(input);
  const allowExternalAiTools = filtered.allowExternalAiTools;
  const names = new Set(filtered.tools.map((t) => t.name));
  const extras: ToolContract<any>[] = [];
  const dynAllowed = applyAllowlists(
    toolsExposedForSkillTurn(input.session, input.dynTools ?? []),
    allowlistsFor(currentToolPolicyAgent(input.agent, input.session, input.settingsStore), input.session, input.settingsStore)
  );
  for (const tool of dynAllowed) {
    if (names.has(tool.name)) continue;
    extras.push(tool);
    names.add(tool.name);
  }
  const merged = extras.length > 0 ? [...filtered.tools, ...extras] : filtered.tools;
  const turnTools = filterFactoryTools(input.session, filterRoomTools(input.session, stripSubagentDeniedTools(
    input.session,
    isCanonicalBotChatSession(input.session) || isRoomMemberSession(input.session)
      ? merged
      : merged.filter((t) => t.name !== MESSAGE_AGENT_TOOL_NAME)
  )), input.settingsStore);
  const profile = runProfileFromSession(input.session);
  const bindPatch = sealTaskRunModePatch(input.session.metadata, profile.mode);
  const workspaceSeal = sealWorkspaceBindingPatch(
    input.session.metadata,
    workspaceBindingFromMetadata(input.session.metadata)
  );

  const toolsetLock = assertToolsetInvariant(
    input.sessionId,
    turnTools.map((t) => t.name),
    input.session.metadata,
    { strict: promptCacheStrictFromEnv(input.env) }
  );

  return {
    allowExternalAiTools,
    turnTools,
    turnShape: {
      systemPromptChars: input.systemPromptChars,
      toolCount: turnTools.length
    },
    metadataPatch: { ...toolsetLock.metadataPatch, ...bindPatch, ...workspaceSeal },
    drifted: toolsetLock.drifted,
    fingerprint: toolsetLock.fingerprint,
    promptCacheKey: toolsetLock.promptCacheKey
  };
}

export function inspectToolExposure(input: Parameters<typeof filterToolsForSession>[0]) {
  const reasons=new Map<string,string>();
  const authorized=authorizeToolsForSession(input,reasons).tools;
  const available=new Set(authorized.map(t=>t.name));
  const provided=new Set(filterToolsForSession(input).tools.map(t=>t.name));
  const mode=readToolExposure(input.settingsStore).mode;
  const items=input.tools.map(t=>({name:t.name,group:toolGroup(t.name).id,tier:toolGroup(t.name).tier,
    state:provided.has(t.name)?'provided':available.has(t.name)&&!(mode==='full'&&['tool_search','load_capability_tool'].includes(t.name))?'pending':'unavailable',
    reason:provided.has(t.name)?'provided':reasons.get(t.name)??(mode==='full'&&['tool_search','load_capability_tool'].includes(t.name)?'mode':'not_loaded')}));
  const count=(state:string)=>items.filter(t=>t.state===state).length;
  return {mode,items,counts:{registered:items.length,available:count('provided')+count('pending'),provided:count('provided'),pending:count('pending'),unavailable:count('unavailable')}};
}

function applyDynamicToolSettings(input: Parameters<typeof authorizeToolsForSession>[0], tools: ToolContract<any>[], assembled: ToolContract<any>[]): ToolContract<any>[] {
  const dynSettings = readDynToolSettings(input.settingsStore);
  const meta = new Set<string>(DYN_META_TOOL_NAMES);
  if (!dynSettings.enabled) {
    tools = tools.filter((t) => !meta.has(t.name));
  } else {
    const allowSave = dynSettings.allowSave || isPtcSession(input.session);
    const needSearch = searchDynToolsNeeded(input.settingsStore, input.session.id, dynSettings);
    const have = new Set(tools.map((t) => t.name));
    for (const t of assembled) {
      if (!meta.has(t.name) || have.has(t.name)) continue;
      if (t.name === 'save_as_tool' && !allowSave) continue;
      if (t.name === 'propose_tool' && !dynSettings.allowPropose) continue;
      if (t.name === SEARCH_DYN_TOOLS_NAME && !needSearch) continue;
      tools.push(t);
      have.add(t.name);
    }
    if (!allowSave) {
      tools = tools.filter((t) => t.name !== 'save_as_tool');
    }
    if (!dynSettings.allowPropose) {
      tools = tools.filter((t) => t.name !== 'propose_tool');
    }
    if (!needSearch) {
      tools = tools.filter((t) => t.name !== SEARCH_DYN_TOOLS_NAME);
    }
  }
  return tools;
}
