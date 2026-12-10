/**
 * Global availability for GET /api/tools.
 * Session-independent gates match authorizeToolsForSession.
 */

import type { ToolContract } from '../types.js';
import { runtimeCapabilityCheck } from '../config/runtime-capabilities.js';
import { envBool } from '../env.js';
import { APP_CONTROL_TOOL_NAMES, readAppControlSettings } from '../app-control/settings.js';
import { SKILL_PROPOSE_TOOL_NAME } from '../skill-proposals/tool.js';
import { readSkillProposalSettings } from '../skill-proposals/settings.js';
import type { WebSettingsReadStore } from './web-settings.js';
import { resolveWebSearchTemplate } from './web-settings.js';
import { toolGroup } from './tool-exposure.js';

export type ToolAvailability = 'available' | 'unconfigured' | 'disabled';

export type ToolUnavailableReason =
  | 'web_search_not_configured'
  | 'computer_use_disabled'
  | 'app_control_disabled'
  | 'browser_tools_disabled'
  | 'tailscale_discovery_disabled'
  | 'skill_proposal_disabled'
  | 'routine_dialog_disabled'
  | 'runtime_capability_disabled';

export interface ToolCatalogEntry {
  name: string;
  group: string;
  availability: ToolAvailability;
  unavailableReason?: ToolUnavailableReason;
}

interface CatalogContext {
  store: WebSettingsReadStore | undefined;
  env: NodeJS.ProcessEnv;
}

type CatalogReason = (ctx: CatalogContext, name: string) => ToolUnavailableReason | undefined;

function daemonControl<T>(store: WebSettingsReadStore | undefined, key: string): T | undefined {
  return store?.getDaemonControl?.(key) as T | undefined;
}

function when(matched: boolean, reason: ToolUnavailableReason): ToolUnavailableReason | undefined {
  if (matched) return reason;
  return undefined;
}

function webSearchReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  const missing = name === 'web_search' && !resolveWebSearchTemplate(ctx.store, ctx.env);
  return when(missing, 'web_search_not_configured');
}

function computerUseOff(store: WebSettingsReadStore | undefined): boolean {
  const saved = daemonControl<{ enabled?: boolean }>(store, 'computer_use_settings');
  return saved?.enabled !== true;
}

function computerUseReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  return when(name.startsWith('lcu_') && computerUseOff(ctx.store), 'computer_use_disabled');
}

function appControlReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  const named = (APP_CONTROL_TOOL_NAMES as readonly string[]).includes(name);
  return when(named && !readAppControlSettings(ctx.store).enabled, 'app_control_disabled');
}

function browserToolsOn(ctx: CatalogContext): boolean {
  const browser = daemonControl<{ enabled?: boolean }>(ctx.store, 'browser_settings');
  if (browser) return browser.enabled === true;
  return envBool(ctx.env, 'RAW_AGENT_BROWSER_TOOLS', false);
}

function browserReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  const browserTool = toolGroup(name).id === 'browser';
  return when(browserTool && !browserToolsOn(ctx), 'browser_tools_disabled');
}

function persistedTailscaleOn(discovery: { enabled?: boolean; tailscaleEnabled?: boolean }): boolean {
  return discovery.enabled === true && discovery.tailscaleEnabled === true;
}

function envTailscaleOn(env: NodeJS.ProcessEnv): boolean {
  const discoveryOn = envBool(env, 'RAW_AGENT_DISCOVERY', true);
  return discoveryOn && envBool(env, 'RAW_AGENT_TAILSCALE_DISCOVERY', false);
}

function tailscaleOn(ctx: CatalogContext): boolean {
  const discovery = daemonControl<{ enabled?: boolean; tailscaleEnabled?: boolean }>(ctx.store, 'discovery_settings');
  if (discovery) return persistedTailscaleOn(discovery);
  return envTailscaleOn(ctx.env);
}

function tailscaleReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  return when(name.startsWith('tailscale_') && !tailscaleOn(ctx), 'tailscale_discovery_disabled');
}

function skillProposalReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  const blocked = name === SKILL_PROPOSE_TOOL_NAME && !readSkillProposalSettings(ctx.store).enabled;
  return when(blocked, 'skill_proposal_disabled');
}

function routineDialogOff(store: WebSettingsReadStore | undefined): boolean {
  const routine = daemonControl<{ dialogToolsEnabled?: boolean }>(store, 'routine.settings');
  return routine?.dialogToolsEnabled === false;
}

function routineReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  return when(name.startsWith('cron_') && routineDialogOff(ctx.store), 'routine_dialog_disabled');
}

function runtimeCapabilityReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  const enabled = runtimeCapabilityCheck(ctx.store, ctx.env)('tools', name);
  return when(enabled === false, 'runtime_capability_disabled');
}

const CATALOG_REASONS: readonly CatalogReason[] = [
  runtimeCapabilityReason,
  webSearchReason,
  computerUseReason,
  appControlReason,
  browserReason,
  tailscaleReason,
  skillProposalReason,
  routineReason
];

function firstReason(ctx: CatalogContext, name: string): ToolUnavailableReason | undefined {
  for (const reasonOf of CATALOG_REASONS) {
    const reason = reasonOf(ctx, name);
    if (reason) return reason;
  }
  return undefined;
}

function availabilityOf(reason: ToolUnavailableReason | undefined): ToolAvailability {
  if (reason === 'web_search_not_configured') return 'unconfigured';
  if (reason) return 'disabled';
  return 'available';
}

function entryFor(ctx: CatalogContext, name: string): ToolCatalogEntry {
  const unavailableReason = firstReason(ctx, name);
  const entry: ToolCatalogEntry = {
    name,
    group: toolGroup(name).id,
    availability: availabilityOf(unavailableReason)
  };
  if (unavailableReason) entry.unavailableReason = unavailableReason;
  return entry;
}

export function describeToolCatalogStatus(input: {
  tools: readonly Pick<ToolContract<any>, 'name'>[];
  settingsStore?: WebSettingsReadStore;
  env?: NodeJS.ProcessEnv;
}): ToolCatalogEntry[] {
  const ctx: CatalogContext = {
    store: input.settingsStore,
    env: input.env ?? process.env
  };
  return input.tools.map((tool) => entryFor(ctx, tool.name));
}
